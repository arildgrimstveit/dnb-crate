import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig, SetPlanV1 } from "@dnb-crate/domain";
import { LOUDNESS_MEASUREMENT_POLICY_ID } from "@dnb-crate/domain";
import { createFakeFfmpegRunner } from "@dnb-crate/audio-renderer";
import { createCatalogRuntime, writeSineWav } from "../src/index.ts";
import type { RenderCheckResult, RenderCheckJoin } from "../src/render/coordinator.ts";
import type { GainPlanResult } from "../src/planning/gain-plan.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(passive = true, probeDurationSec?: number) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dnb-workflow-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const library = path.join(root, "library");
  await mkdir(library);
  const config: AppConfig = {
    databasePath: path.join(root, "catalog.sqlite"),
    libraryRoots: [library],
    outputRoot: path.join(root, "output"),
    logLevel: "error",
    supportedExtensions: [".wav"],
    analysis: { defaultEngine: "dnb-crate-dsp", keyAnalysis: "off" },
  };
  const runtime = createCatalogRuntime(config, undefined, {
    useFakeFfmpeg: true,
    passive,
    ...(probeDurationSec != null
      ? { processRunner: createFakeFfmpegRunner({ probeDurationSec }) }
      : {}),
  });
  cleanup.push(() => runtime.close());
  return { root, library, config, runtime };
}
const brief = { name: "First mix", targetDurationMinutes: 3, seed: 9 };
describe("durable mix workflows", () => {
  it("starts idempotently, rejects token conflicts and leaves passive readers passive", async () => {
    const { runtime } = await fixture();
    const first = runtime.workflows.start({ brief, requestToken: "request-1" });
    expect(runtime.workflows.start({ brief, requestToken: "request-1" })).toEqual(first);
    expect(() =>
      runtime.workflows.start({
        brief: { ...brief, name: "Different" },
        requestToken: "request-1",
      }),
    ).toThrow(/different brief/);
    runtime.workflows.kick();
    expect(runtime.workflows.get(first.id).status).toBe("queued");
    expect(() =>
      runtime.workflows.start({ brief: { ...brief, qualityPolicy: "off" }, requestToken: "off" }),
    ).toThrow(/strict/);
  });
  it("blocks unreadable roots with a private actionable report and resumes after repair", async () => {
    const { runtime, library } = await fixture(false);
    await rm(library, { recursive: true });
    const first = runtime.workflows.start({ brief, requestToken: "root" });
    await expect.poll(() => runtime.workflows.get(first.id).status).toBe("blocked");
    const blocked = runtime.workflows.get(first.id);
    expect(blocked.issues.some((i) => i.code === "NO_READABLE_ROOT" && i.nextAction)).toBe(true);
    expect(JSON.stringify(blocked)).not.toContain(library);
    await mkdir(library);
    await runtime.workflows.resume(first.id);
    await expect.poll(() => runtime.workflows.get(first.id).stage).not.toBe("preflight");
  });
  it("does not enqueue analysis when current DSP results already cover the candidates", async () => {
    const { runtime, library } = await fixture(false);
    await writeSineWav(path.join(library, "source.wav"), { durationMs: 1000 });
    await runtime.service.scanLibrary();
    const track = runtime.repository.listAll()[0]!;
    await runtime.service.waitForAnalysisJob(
      runtime.service.startTrackAnalysis({ trackIds: [track.id] }).job.id,
    );
    const first = runtime.workflows.start({ brief, requestToken: "reuse-analysis" });
    const result = await runtime.workflows.wait(first.id);
    expect(result.analysisJobIds).toEqual([]);
    expect(result.completedStages).toContain("analysis");
  });
  it("schedules re-analysis when tempo bounds change and not when they repeat (R10)", async () => {
    const { runtime, library, config } = await fixture(false);
    await writeSineWav(path.join(library, "source.wav"), { durationMs: 1000 });
    await runtime.service.scanLibrary();
    const track = runtime.repository.listAll()[0]!;
    await runtime.service.waitForAnalysisJob(
      runtime.service.startTrackAnalysis({ trackIds: [track.id] }).job.id,
    );
    const first = runtime.workflows.start({ brief, requestToken: "bounds-agree-1" });
    const defaultResult = await runtime.workflows.wait(first.id);
    expect(defaultResult.analysisJobIds).toEqual([]);
    await runtime.close();
    cleanup.pop();

    // Reopen with configured tempo bounds: the default-identity row is now
    // stale to the repository's scope selection AND to the workflow's
    // scheduler (the old workflow compared the bare analyzer version and
    // treated the row as current, so the two disagreed).
    const bounds = { bpmMin: 160, bpmMax: 190 };
    const reopened = createCatalogRuntime(
      { ...config, analysis: { ...config.analysis!, ...bounds } },
      undefined,
      { useFakeFfmpeg: true, passive: false },
    );
    cleanup.push(() => reopened.close());
    expect(reopened.analyses.listIdsForScope("stale", bounds)).toContain(track.id);
    const second = reopened.workflows.start({ brief, requestToken: "bounds-agree-2" });
    const boundsResult = await reopened.workflows.wait(second.id);
    expect(boundsResult.analysisJobIds).not.toEqual([]);

    // With bounds unchanged now, the custom-identity row is current: the
    // workflow schedules no redundant DSP pass (the old bare-version
    // comparison would have re-enqueued it).
    const third = reopened.workflows.start({ brief, requestToken: "bounds-agree-3" });
    const repeatResult = await reopened.workflows.wait(third.id);
    expect(repeatResult.analysisJobIds).toEqual([]);
    expect(reopened.analyses.listIdsForScope("stale", bounds)).not.toContain(track.id);
  });
  it("an unsuitable empty library retains a partial plan and never schedules render", async () => {
    const { runtime } = await fixture(false);
    const first = runtime.workflows.start({ brief, requestToken: "empty" });
    const result = await runtime.workflows.wait(first.id);
    expect(result.status).toBe("blocked");
    expect(result.renderJobId).toBeNull();
    expect(result.completedStages).toContain("analysis");
    expect(result.planId).not.toBeNull();
    expect(runtime.service.getSetPlan(result.planId!).qualityPolicy).toBe("strict");
  });
  it("atomically associates bounded analysis children and reuses the child after reopen", async () => {
    const { runtime, library, config } = await fixture();
    for (let i = 0; i < 2005; i++) {
      runtime.repository.upsertFromScan({
        filePath: path.join(library, `${i}.wav`),
        fileFingerprint: `fingerprint-${i}`,
        title: `Track ${i}`,
        artist: null,
        album: null,
        durationMs: 1000,
        sampleRateHz: 44100,
        channels: 1,
        bpm: null,
        bpmSource: null,
        musicalKey: null,
        camelotKey: null,
        keySource: null,
      });
    }
    const row = runtime.workflows.start({ brief, requestToken: "chunk" });
    row.stage = "analysis";
    row.candidates = Object.fromEntries(
      runtime.repository.listAll().map((t) => [t.id, t.fileFingerprint]),
    );
    runtime.workflows.repository.save(row);
    runtime.workflows.canRun = () => true;
    runtime.workflows.kick();
    await expect.poll(() => runtime.workflows.get(row.id).analysisJobIds.length).toBe(1);
    const child = runtime.workflows.get(row.id).analysisJobIds[0]!;
    expect(runtime.analysisJobs.require(child).trackIds).toHaveLength(100);
    await runtime.close();
    const reopened = createCatalogRuntime(config, undefined, {
      passive: true,
      useFakeFfmpeg: true,
    });
    cleanup.push(() => reopened.close());
    reopened.workflows.canRun = () => true;
    reopened.workflows.kick();
    expect(reopened.workflows.get(row.id).analysisJobIds).toEqual([child]);
    reopened.analysisJobs.claimNextQueued();
    reopened.analysisJobs.markSucceeded(child, reopened.analysisJobs.require(child).trackIds, []);
    await expect
      .poll(() => {
        reopened.workflows.kick();
        return reopened.workflows.get(row.id).analysisJobIds.length;
      })
      .toBe(2);
    expect(
      reopened.analysisJobs.require(reopened.workflows.get(row.id).analysisJobIds[1]!).trackIds,
    ).toHaveLength(100);
  });
  it("cancel affects exclusively owned jobs and survives reopening", async () => {
    const { runtime, config } = await fixture();
    const row = runtime.workflows.start({ brief, requestToken: "cancel" });
    const owned = runtime.analysisJobs.insertQueued([]);
    const unrelated = runtime.analysisJobs.insertQueued([]);
    row.analysisJobIds = [owned.id];
    runtime.workflows.repository.save(row);
    expect(runtime.workflows.cancel(row.id).status).toBe("cancelled");
    expect(runtime.analysisJobs.require(owned.id).status).toBe("cancelled");
    expect(runtime.analysisJobs.require(unrelated.id).status).toBe("queued");
    await runtime.close();
    const reader = createCatalogRuntime(config, undefined, { passive: true, useFakeFfmpeg: true });
    cleanup.push(() => reader.close());
    expect(reader.workflows.get(row.id).status).toBe("cancelled");
  });
  it("cannot resurrect a cancelled workflow from an in-flight step", async () => {
    const { runtime } = await fixture(false);
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let entered = false;
    const original = runtime.workflows.preflight.check.bind(runtime.workflows.preflight);
    const spy = vi.spyOn(runtime.workflows.preflight, "check").mockImplementation(async () => {
      if (!entered) {
        entered = true;
        await gate;
      }
      return original();
    });
    const first = runtime.workflows.start({ brief, requestToken: "cancel-race" });
    await expect.poll(() => runtime.workflows.get(first.id).status).toBe("running");
    expect(runtime.workflows.cancel(first.id).status).toBe("cancelled");
    release();
    const settled = await runtime.workflows.wait(first.id);
    expect(settled.status).toBe("cancelled");
    expect(runtime.workflows.get(first.id).status).toBe("cancelled");
    spy.mockRestore();
  });
  it("does not requeue analysis when KeyFinder becomes unavailable", async () => {
    const { runtime } = await fixture();
    const row = runtime.workflows.start({ brief, requestToken: "key-gone" });
    row.stage = "plan";
    row.candidates = {};
    row.completedStages = ["preflight", "scan", "analysis"];
    row.dependencies.keyfinder = "abc";
    row.status = "blocked";
    runtime.workflows.repository.save(row);
    vi.spyOn(runtime.workflows.preflight, "check").mockResolvedValue({
      ready: true,
      issues: [],
      dependencies: { keyfinder: null, ffmpeg: "1", ffprobe: "1" },
    });
    await runtime.workflows.resume(row.id);
    expect(runtime.workflows.get(row.id).stage).toBe("plan");
  });

  it("rechecks analysis when a KeyFinder identity appears or changes", async () => {
    const { runtime } = await fixture();
    const row = runtime.workflows.start({ brief, requestToken: "key-new" });
    const child = runtime.analysisJobs.insertQueued([]);
    runtime.analysisJobs.claimNextQueued();
    runtime.analysisJobs.markSucceeded(child.id, [], []);
    row.stage = "plan";
    row.candidates = {};
    row.analysisJobIds = [child.id];
    row.completedStages = ["preflight", "scan", "analysis"];
    row.dependencies.keyfinder = null;
    row.status = "blocked";
    runtime.workflows.repository.save(row);
    vi.spyOn(runtime.workflows.preflight, "check").mockResolvedValue({
      ready: true,
      issues: [],
      dependencies: { keyfinder: "new-identity", ffmpeg: "1", ffprobe: "1" },
    });
    await runtime.workflows.resume(row.id);
    expect(runtime.workflows.get(row.id).stage).toBe("analysis");
    expect(runtime.analysisJobs.require(child.id).status).toBe("queued");
  });

  it("does not silently replan changed sources on resume", async () => {
    const { runtime, library } = await fixture();
    await writeSineWav(path.join(library, "source.wav"), { durationMs: 1000 });
    await runtime.service.scanLibrary();
    const row = runtime.workflows.start({ brief, requestToken: "source" });
    row.candidates = Object.fromEntries(
      runtime.repository.listAll().map((t) => [t.id, t.fileFingerprint]),
    );
    row.planId = crypto.randomUUID();
    row.status = "blocked";
    runtime.workflows.repository.save(row);
    await writeFile(path.join(library, "source.wav"), "changed");
    await expect(runtime.workflows.resume(row.id)).rejects.toThrow(/Sources changed/);
    expect(runtime.workflows.get(row.id).planId).toBe(row.planId);
  });
  it("rejects unwritable output and output/library overlap", async () => {
    const { runtime, config, root, library } = await fixture();
    config.outputRoot = library;
    expect(
      (await runtime.workflows.preflight.check()).issues.some(
        (i) => i.code === "OUTPUT_CONTAINMENT",
      ),
    ).toBe(true);
    const file = path.join(root, "file");
    await writeFile(file, "occupied");
    config.outputRoot = file;
    expect(
      (await runtime.workflows.preflight.check()).issues.some(
        (i) => i.code === "OUTPUT_UNWRITABLE",
      ),
    ).toBe(true);
  });
  it("fails the early capability check when Rubber Band R3 is unusable (Q09)", async () => {
    // The default workflow stamps rate-regions v2, whose tempo-matched
    // joins need the standalone CLI. A user without a working R3 must
    // learn it HERE - before scan/analysis/planning - with the exact next
    // action, not from checkPlan after the expensive stages.
    const { runtime, config, root } = await fixture();
    const dummy = path.join(root, "not-a-cli");
    await writeFile(dummy, "definitely not an executable");
    config.rubberbandPath = dummy;
    const result = await runtime.workflows.preflight.check();
    const issue = result.issues.find((i) => i.code === "RUBBERBAND_REQUIRED");
    expect(issue?.severity).toBe("error");
    expect(issue?.nextAction).toMatch(/rubberbandPath/);
    expect(result.ready).toBe(false);
  });
  it("rolls plan creation back if its checkpoint fails, then resumes without duplicate plans", async () => {
    const { runtime } = await fixture();
    const row = runtime.workflows.start({ brief, requestToken: "plan-crash" });
    row.stage = "plan";
    row.candidates = {};
    row.dependencies.keyfinder = null;
    row.completedStages = ["preflight", "scan", "analysis"];
    runtime.workflows.repository.save(row);
    const original = runtime.setPlans.save.bind(runtime.setPlans);
    const fault = vi.spyOn(runtime.setPlans, "save").mockImplementation((...args) => {
      original(...args);
      throw new Error("crash after plan insert");
    });
    runtime.workflows.canRun = () => true;
    runtime.workflows.kick();
    await expect.poll(() => runtime.workflows.get(row.id).status).toBe("blocked");
    expect(runtime.workflows.get(row.id).planId).toBeNull();
    expect(runtime.db.prepare("SELECT COUNT(*) AS n FROM set_plans").get()).toEqual({ n: 0 });
    fault.mockRestore();
    await runtime.workflows.resume(row.id);
    await expect
      .poll(() => {
        runtime.workflows.kick();
        return runtime.workflows.get(row.id).planId;
      })
      .not.toBeNull();
    expect(runtime.db.prepare("SELECT COUNT(*) AS n FROM set_plans").get()).toEqual({ n: 1 });
  });

  it("reuses a reserved render child after failure immediately following enqueue", async () => {
    const { runtime, config } = await fixture();
    const plan = runtime.service.createSetPlan(brief).plan;
    const row = runtime.workflows.start({ brief, requestToken: "render-crash" });
    row.stage = "render";
    row.candidates = {};
    row.planId = plan.id;
    row.renderJobId = crypto.randomUUID();
    row.renderJobIds = [row.renderJobId];
    runtime.workflows.repository.save(row);
    vi.spyOn(runtime.service, "startSetRender").mockImplementation((input) => {
      runtime.renderJobs.insertQueued({
        id: input.workflowJobId!,
        kind: "full",
        setPlanId: input.setPlanId,
      });
      return Promise.reject(new Error("crash after enqueue"));
    });
    runtime.workflows.canRun = () => true;
    runtime.workflows.kick();
    await expect.poll(() => runtime.workflows.get(row.id).status).toBe("failed");
    expect(runtime.workflows.get(row.id).renderJobId).toBe(row.renderJobId);
    await runtime.close();
    const reopened = createCatalogRuntime(config, undefined, {
      passive: true,
      useFakeFfmpeg: true,
    });
    cleanup.push(() => reopened.close());
    await reopened.workflows.resume(row.id);
    reopened.workflows.canRun = () => true;
    const enqueue = vi.spyOn(reopened.service, "startSetRender");
    reopened.workflows.kick();
    expect(reopened.workflows.get(row.id).renderJobId).toBe(row.renderJobId);
    expect(enqueue).not.toHaveBeenCalled();
    expect(reopened.db.prepare("SELECT COUNT(*) AS n FROM render_jobs").get()).toEqual({ n: 1 });
  });

  it.each(["withheld", "bad-check", "bad-file"])(
    "never reports success for %s output",
    async (failure) => {
      const { runtime } = await fixture();
      const plan = runtime.service.createSetPlan(brief).plan;
      const row = runtime.workflows.start({ brief, requestToken: failure });
      row.stage = "check";
      row.candidates = {};
      row.planId = plan.id;
      row.renderJobId = crypto.randomUUID();
      runtime.workflows.repository.save(row);
      const base = runtime.renderJobs.insertQueued({
        id: row.renderJobId,
        kind: "full",
        setPlanId: plan.id,
      });
      vi.spyOn(runtime.service, "getRenderStatus").mockReturnValue({
        ...base,
        status: "succeeded",
        outputRootRelativePath: "renders/master.flac",
        listenRootRelativePath: failure === "withheld" ? null : "renders/listen.flac",
      });
      vi.spyOn(runtime.service, "checkRender").mockResolvedValue({
        renderJobId: row.renderJobId,
        outputPath: "private-path",
        durationMs: 180000,
        plannedDurationMs: 180000,
        durationErrorMs: 0,
        durationStatus: "pass",
        interiorSilence: [],
        joins: [],
        failures: [],
        warnings: [],
        measurementPolicy: LOUDNESS_MEASUREMENT_POLICY_ID,
        levelCheck: {
          policy: LOUDNESS_MEASUREMENT_POLICY_ID,
          aimLu: 1,
          verifyBudgetLu: 2,
          severeLu: 3,
          blockedJoinOrders: [],
        },
        verification: {
          source: "measured",
          outputChecksumSha256: `${"0".repeat(64)}`,
          policy: LOUDNESS_MEASUREMENT_POLICY_ID,
          checkedAt: new Date().toISOString(),
        },
        ok: failure !== "bad-check",
        audioVerification: {
          mode: "fast",
          scope: "source-decks",
          probedJoins: [],
          attemptedJoins: [],
          measuredJoins: [],
        },
      });
      vi.spyOn(runtime.workflows.preflight, "verifyOutput").mockResolvedValue(
        failure !== "bad-file",
      );
      runtime.workflows.canRun = () => true;
      runtime.workflows.kick();
      await expect.poll(() => runtime.workflows.get(row.id).status).toBe("failed");
      const result = runtime.workflows.get(row.id);
      expect(result.result).toMatchObject({ verified: false, master: "renders/master.flac" });
      expect(JSON.stringify(result)).not.toContain("private-path");
    },
  );

  it("migrates a prior catalog while preserving plans, tracks and evidence", async () => {
    const { runtime, library, config } = await fixture();
    await writeSineWav(path.join(library, "source.wav"), { durationMs: 1000 });
    await runtime.service.scanLibrary();
    const track = runtime.repository.listAll()[0]!;
    runtime.service.updateTrackMetadata(track.id, { musicalKey: "Am", keySource: "manual" });
    runtime.analyses.upsertBeatAnchor(track.id, 100);
    const plan = runtime.service.createSetPlan(brief).plan;
    runtime.db.exec(
      "DROP TABLE mix_workflows; DROP TABLE analysis_stages; DELETE FROM schema_migrations WHERE id >= 16",
    );
    await runtime.close();
    const reopened = createCatalogRuntime(config, undefined, {
      passive: true,
      useFakeFfmpeg: true,
    });
    cleanup.push(() => reopened.close());
    expect(reopened.repository.findById(track.id)).toMatchObject({
      musicalKey: "Am",
      keySource: "manual",
    });
    expect(reopened.service.getSetPlan(plan.id)).toEqual(plan);
    expect(reopened.analyses.getBeatAnchorMs(track.id)).toBe(100);
    expect(reopened.analyses.getStage(track.id, "key")).toBeNull();
  });

  describe("L06 bounded loudness repair (19 October incident)", () => {
    function loudnessFailingJoin(order: number): RenderCheckJoin {
      return {
        order,
        outgoingTitle: "Feel Love Again",
        incomingTitle: "Love You So",
        template: "equal_power_crossfade",
        barCount: null,
        phraseShape: null,
        exitKind: null,
        mixOutMs: null,
        mixInMs: null,
        incomingDropMs: null,
        outgoingLufs: -14.2,
        incomingLufs: -14.2,
        outgoingGainDb: 0,
        incomingGainDb: -5,
        camelotDistance: null,
        residualMs: null,
        storedGridResidualMs: null,
        residualKind: "stored-grid-consistency",
        evidenceSource: "missing",
        audioStatus: "unmeasured",
        audioUnmeasuredReason: null,
        audioFindings: [],
        sourceDeckProbe: null,
        plannedLevelStepLu: -5,
        levelStepLu: -6.5,
        levelStepStatus: "fail",
        levelStepReason:
          "measured level step -6.50 LU is a severe loudness discontinuity (above 3 LU)",
        levelCheckDetail: null,
        predictedEndpointStepLu: null,
        predictedMinusMeasuredLu: null,
        lowOverlapSec: null,
        outgoingRate: 1,
        incomingRate: 1,
        downbeatOffsetMs: null,
        alignmentPeriodMs: null,
        alignmentMode: null,
        onsetLockBeats: null,
        windowInSilence: false,
        overlapAtMs: 29_000,
      };
    }

    function checkResult(
      renderJobId: string,
      options: {
        ok: boolean;
        joins?: RenderCheckJoin[];
        interiorSilence?: Array<{ startMs: number; endMs: number; durationMs: number }>;
      },
    ): RenderCheckResult {
      return {
        renderJobId,
        outputPath: "renders/master.flac",
        durationMs: 180_000,
        plannedDurationMs: 180_000,
        durationErrorMs: 0,
        durationStatus: "pass",
        interiorSilence: options.interiorSilence ?? [],
        joins: options.joins ?? [],
        failures: options.ok ? [] : ["join 0 severe loudness discontinuity"],
        warnings: [],
        measurementPolicy: LOUDNESS_MEASUREMENT_POLICY_ID,
        levelCheck: {
          policy: LOUDNESS_MEASUREMENT_POLICY_ID,
          aimLu: 1,
          verifyBudgetLu: 2,
          severeLu: 3,
          blockedJoinOrders: options.ok ? [] : [0],
        },
        verification: {
          source: "measured",
          outputChecksumSha256: `${"0".repeat(64)}`,
          policy: LOUDNESS_MEASUREMENT_POLICY_ID,
          checkedAt: new Date().toISOString(),
        },
        ok: options.ok,
        audioVerification: {
          mode: "fast",
          scope: "source-decks",
          probedJoins: [],
          attemptedJoins: [],
          measuredJoins: [],
        },
      };
    }

    async function checkStageFixture(token: string, probeDurationSec?: number) {
      const { runtime, library, config } = await fixture(false, probeDurationSec);
      // Real sources and a hand-built renderable plan: repair
      // re-renders run through the REAL pipeline (fake probe reports
      // 15 s files, so windows stay within it — same shape as the
      // render fixtures).
      await writeSineWav(path.join(library, "alpha.wav"), {
        title: "Alpha",
        artist: "A",
        durationMs: 8000,
      });
      await writeSineWav(path.join(library, "bravo.wav"), {
        title: "Bravo",
        artist: "B",
        durationMs: 8000,
      });
      await runtime.service.scanLibrary();
      const tracks = runtime.service.searchTracks({ limit: 50 }).tracks;
      // Analysis first: repair re-renders go through the REAL render
      // pipeline, which validates readiness against stored evidence.
      const analysisStart = runtime.service.startTrackAnalysis({
        trackIds: tracks.map((track) => track.id),
      });
      await runtime.service.waitForAnalysisJob(analysisStart.job.id, 60_000);
      const plan: SetPlanV1 = {
        schemaVersion: 1,
        id: crypto.randomUUID(),
        name: "Repair fixture mix",
        targetDurationMs: 15_000,
        targetBpm: 174,
        requestedArc: [
          { atFraction: 0, targetEnergy: 3 },
          { atFraction: 1, targetEnergy: 6 },
        ],
        entries: [
          {
            id: crypto.randomUUID(),
            trackId: tracks[0]!.id,
            order: 0,
            sourceStartMs: 0,
            sourceEndMs: 8000,
            timelineStartMs: 0,
            playbackRate: 1,
            gainDb: 0,
            transitionToNext: {
              id: crypto.randomUUID(),
              type: "crossfade",
              durationMs: 1000,
              outgoingCuePointId: null,
              incomingCuePointId: null,
              parameters: { purpose: "repair-fixture" },
            },
          },
          {
            id: crypto.randomUUID(),
            trackId: tracks[1]!.id,
            order: 1,
            sourceStartMs: 0,
            sourceEndMs: 8000,
            timelineStartMs: 7000,
            playbackRate: 1,
            gainDb: 0,
            transitionToNext: null,
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      runtime.setPlans.save(plan, 1, {
        seed: 1,
        selected: [],
        rejected: [],
        harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
      });
      const row = runtime.workflows.start({ brief, requestToken: token });
      row.stage = "check";
      row.candidates = {};
      row.planId = plan.id;
      row.renderJobId = crypto.randomUUID();
      row.renderJobIds = [row.renderJobId];
      row.completedStages = ["preflight", "scan", "analysis", "plan", "validate", "render"];
      runtime.workflows.repository.save(row);
      const base = runtime.renderJobs.insertQueued({
        id: row.renderJobId,
        kind: "full",
        setPlanId: plan.id,
      });
      vi.spyOn(runtime.service, "getRenderStatus").mockReturnValue({
        ...base,
        status: "succeeded",
        outputRootRelativePath: "renders/master.flac",
        listenRootRelativePath: "renders/listen.flac",
      });
      vi.spyOn(runtime.workflows.preflight, "verifyOutput").mockResolvedValue(true);
      return { runtime, config, row, plan };
    }

    it(
      "repairs a gain-repairable loudness failure with one bounded re-render",
      { timeout: 120_000 },
      async () => {
        const { runtime, row, plan } = await checkStageFixture("loud-repair");
        let fullChecks = 0;
        vi.spyOn(runtime.service, "checkRender").mockImplementation((id) => {
          // Preview checks (the short verification of the solver
          // proposal) pass; the first FULL check fails, the repaired one
          // passes.
          const kind = runtime.renderJobs.findById(id)?.kind ?? "full";
          if (kind === "preview") {
            return Promise.resolve(
              checkResult(id, {
                ok: true,
                joins: [
                  {
                    ...loudnessFailingJoin(0),
                    levelStepLu: 0,
                    levelStepStatus: "pass",
                    levelStepReason: null,
                  },
                ],
              }),
            );
          }
          fullChecks += 1;
          return Promise.resolve(
            fullChecks === 1
              ? checkResult(id, { ok: false, joins: [loudnessFailingJoin(0)] })
              : checkResult(id, { ok: true, joins: [] }),
          );
        });
        const solve = vi.spyOn(runtime.service, "solvePlanSequenceGains").mockImplementation(
          (_setPlanId: string, options?: { apply?: boolean }) =>
            ({
              status: "solved",
              policyVersion: 1,
              gains: [{ entryId: plan.entries[0]!.id, gainDb: -3.2, atBound: "max" }],
              joins: [
                {
                  index: 0,
                  ungainedDifferenceLu: -3.3,
                  predictedStepLu: -1,
                  withinBudget: true,
                  profileSufficientEvidence: true,
                },
              ],
              profiles: [],
              blocking: null,
              unknownJoins: [],
              applied: options?.apply === true,
            }) satisfies GainPlanResult & { applied: boolean },
        );
        runtime.workflows.canRun = () => true;
        runtime.workflows.kick();
        // One real repair render runs through the pipeline: allow time.
        await expect
          .poll(() => runtime.workflows.get(row.id).status, { timeout: 60_000 })
          .toBe("succeeded");
        const done = runtime.workflows.get(row.id);
        expect(done.result?.verified).toBe(true);
        // The repair is recorded and bounded: one attempt, two full
        // renders, plus the short-preview verification of the proposal.
        expect(done.loudnessRepairs).toHaveLength(1);
        expect(done.loudnessRepairs![0]!.outcome).toBe("gain-adjusted-re-render");
        expect(done.loudnessRepairs![0]!.failingJoinOrders).toEqual([0]);
        expect(done.loudnessRepairs![0]!.proposedGains).toEqual([
          { entryId: plan.entries[0]!.id, gainDb: -3.2 },
        ]);
        expect(done.loudnessRepairs![0]!.previewRenderId).toBeTruthy();
        expect(done.loudnessRepairs![0]!.previewVerdict).toBe("pass");
        expect(done.renderJobIds).toHaveLength(2);
        expect(fullChecks).toBe(2);
        expect(solve).toHaveBeenCalledTimes(2);
        expect(done.issues.some((issue) => issue.code === "LOUDNESS_REPAIR_APPLIED")).toBe(true);
        expect(done.completedStages).toContain("check");
      },
    );

    it(
      "rejects a solver proposal whose short preview still fails, without a full render",
      { timeout: 120_000 },
      async () => {
        const { runtime, row, plan } = await checkStageFixture("loud-preview-reject");
        vi.spyOn(runtime.service, "checkRender").mockImplementation((id) =>
          // The preview measures the rendered blend under the solved
          // gains AND under the window alternative, and STILL reports a
          // severe discontinuity.
          Promise.resolve(checkResult(id, { ok: false, joins: [loudnessFailingJoin(0)] })),
        );
        vi.spyOn(runtime.service, "solvePlanSequenceGains").mockImplementation(
          (_setPlanId: string, options?: { apply?: boolean }) =>
            ({
              status: "solved",
              policyVersion: 1,
              gains: [{ entryId: plan.entries[0]!.id, gainDb: -3.2, atBound: "max" }],
              joins: [],
              profiles: [],
              blocking: null,
              unknownJoins: [],
              applied: options?.apply === true,
            }) satisfies GainPlanResult & { applied: boolean },
        );
        runtime.workflows.canRun = () => true;
        runtime.workflows.kick();
        await expect
          .poll(() => runtime.workflows.get(row.id).status, { timeout: 60_000 })
          .toBe("failed");
        const done = runtime.workflows.get(row.id);
        // Gain preview failed, then the window alternative was tried and
        // ITS preview failed too: the outcome records both.
        expect(done.loudnessRepairs![0]!.outcome).toBe("window-preview-rejected");
        expect(done.loudnessRepairs![0]!.previewRenderId).toBeTruthy();
        expect(done.loudnessRepairs![0]!.previewVerdict).toBe("fail");
        expect(done.loudnessRepairs![0]!.windowDurationMs).toBeGreaterThan(0);
        // The full render was never spent: only the original job exists.
        expect(done.renderJobIds).toHaveLength(1);
        const rejected = done.issues.find(
          (issue) => issue.code === "LOUDNESS_REPAIR_PREVIEW_REJECTED",
        );
        expect(rejected).toBeDefined();
        expect(rejected!.nextAction).toMatch(/windows or replace a track/);
      },
    );

    it(
      "falls back to a window alternative when gains cannot change, and re-renders when its preview verifies",
      { timeout: 120_000 },
      async () => {
        // The re-windowed plan (6 s overlap over the 8 s windows) plays
        // 10 s — probe the fake outputs at 10 s so the real repair render
        // passes its duration check.
        const { runtime, row, plan } = await checkStageFixture("loud-window", 10);
        let fullChecks = 0;
        vi.spyOn(runtime.service, "checkRender").mockImplementation((id) => {
          const kind = runtime.renderJobs.findById(id)?.kind ?? "full";
          if (kind === "preview") {
            // The only preview in this flow is the WINDOW alternative's
            // (no gain change was available, so no gain preview ran): it
            // verifies.
            const verdict = {
              ...loudnessFailingJoin(0),
              levelStepLu: 0,
              levelStepStatus: "pass",
              levelStepReason: null,
            } as RenderCheckJoin;
            return Promise.resolve(checkResult(id, { ok: false, joins: [verdict] }));
          }
          fullChecks += 1;
          return Promise.resolve(
            fullChecks === 1
              ? checkResult(id, { ok: false, joins: [loudnessFailingJoin(0)] })
              : checkResult(id, { ok: true, joins: [] }),
          );
        });
        vi.spyOn(runtime.service, "solvePlanSequenceGains").mockImplementation(
          (_setPlanId: string, options?: { apply?: boolean }) =>
            ({
              status: "solved",
              policyVersion: 1,
              // Gains equal the current plan: no gain change available.
              gains: plan.entries.map((entry) => ({
                entryId: entry.id,
                gainDb: entry.gainDb,
                atBound: "none",
              })),
              joins: [],
              profiles: [],
              blocking: null,
              unknownJoins: [],
              applied: options?.apply === true,
            }) satisfies GainPlanResult & { applied: boolean },
        );
        runtime.workflows.canRun = () => true;
        runtime.workflows.kick();
        await expect
          .poll(() => runtime.workflows.get(row.id).status, { timeout: 120_000 })
          .toBe("succeeded");
        const done = runtime.workflows.get(row.id);
        expect(done.loudnessRepairs![0]!.outcome).toBe("window-adjusted-re-render");
        expect(done.loudnessRepairs![0]!.windowDurationMs).toBeGreaterThan(0);
        expect(done.renderJobIds).toHaveLength(2);
        expect(done.result?.verified).toBe(true);
        expect(done.issues.some((issue) => issue.code === "LOUDNESS_REPAIR_WINDOW_APPLIED")).toBe(
          true,
        );
        // The failing transition was actually re-windowed on the plan.
        const updatedTransition = runtime.service.getSetPlan(row.planId!).entries[0]!
          .transitionToNext!;
        expect(updatedTransition.durationMs).toBe(done.loudnessRepairs![0]!.windowDurationMs);
      },
    );

    it("fails actionably when the pinned chain is infeasible", async () => {
      const { runtime, row } = await checkStageFixture("loud-pin");
      vi.spyOn(runtime.service, "checkRender").mockImplementation((id) =>
        Promise.resolve(checkResult(id, { ok: false, joins: [loudnessFailingJoin(0)] })),
      );
      vi.spyOn(runtime.service, "solvePlanSequenceGains").mockImplementation(
        () =>
          ({
            status: "unsatisfiable",
            policyVersion: 1,
            gains: [],
            joins: [],
            profiles: [],
            blocking: {
              kind: "pin",
              entryIndex: 1,
              joinIndex: 0,
              detail: "pinned gain -5.0 dB lies outside the feasible interval",
            },
            unknownJoins: [],
            applied: false,
          }) satisfies GainPlanResult & { applied: boolean },
      );
      runtime.workflows.canRun = () => true;
      runtime.workflows.kick();
      await expect
        .poll(() => runtime.workflows.get(row.id).status, { timeout: 60_000 })
        .toBe("failed");
      const done = runtime.workflows.get(row.id);
      const attempt = done.loudnessRepairs![0]!;
      // Unsatisfiable gains -> the window fallback ran and its preview
      // also failed; the outcome and blocker record both.
      expect(["unsatisfiable", "window-preview-rejected"]).toContain(attempt.outcome);
      expect(attempt.blocking!.kind).toBe("pin");
      expect(done.renderJobIds).toHaveLength(1);
      const blocked = done.issues.find((issue) => issue.code === "LOUDNESS_REPAIR_BLOCKED");
      expect(blocked).toBeDefined();
      expect(blocked!.message).toMatch(/pinned gain -5\.0 dB/);
      expect(blocked!.nextAction).toMatch(/plan:update/);
    });

    it("never re-renders when the solved gains equal the current gains", async () => {
      const { runtime, row, plan } = await checkStageFixture("loud-nochange");
      vi.spyOn(runtime.service, "checkRender").mockImplementation((id) =>
        Promise.resolve(checkResult(id, { ok: false, joins: [loudnessFailingJoin(0)] })),
      );
      vi.spyOn(runtime.service, "solvePlanSequenceGains").mockImplementation(
        (_setPlanId: string, options?: { apply?: boolean }) =>
          ({
            status: "solved",
            policyVersion: 1,
            gains: plan.entries.map((entry) => ({
              entryId: entry.id,
              gainDb: entry.gainDb,
              atBound: "none",
            })),
            joins: [],
            profiles: [],
            blocking: null,
            unknownJoins: [],
            applied: options?.apply === true,
          }) satisfies GainPlanResult & { applied: boolean },
      );
      runtime.workflows.canRun = () => true;
      runtime.workflows.kick();
      await expect
        .poll(() => runtime.workflows.get(row.id).status, { timeout: 60_000 })
        .toBe("failed");
      const done = runtime.workflows.get(row.id);
      // No gain change -> the window fallback ran (its preview also
      // fails under this mock): both remedies are recorded, no render
      // was spent on identical gains.
      expect(done.loudnessRepairs![0]!.outcome).toBe("window-preview-rejected");
      expect(done.loudnessRepairs![0]!.windowDurationMs).toBeGreaterThan(0);
      expect(done.renderJobIds).toHaveLength(1);
      expect(done.issues.some((issue) => issue.code === "LOUDNESS_REPAIR_BLOCKED")).toBe(true);
    });

    it(
      "exhausts the repair budget honestly after two gain repairs",
      { timeout: 120_000 },
      async () => {
        const { runtime, row, plan } = await checkStageFixture("loud-budget");
        vi.spyOn(runtime.service, "checkRender").mockImplementation((id) => {
          // Previews pass (the proposals verify); every FULL check fails.
          const kind = runtime.renderJobs.findById(id)?.kind ?? "full";
          return Promise.resolve(
            kind === "preview"
              ? checkResult(id, {
                  ok: true,
                  joins: [
                    {
                      ...loudnessFailingJoin(0),
                      levelStepLu: 0,
                      levelStepStatus: "pass",
                      levelStepReason: null,
                    },
                  ],
                })
              : checkResult(id, { ok: false, joins: [loudnessFailingJoin(0)] }),
          );
        });
        vi.spyOn(runtime.service, "solvePlanSequenceGains").mockImplementation(
          (_setPlanId: string, options?: { apply?: boolean }) =>
            ({
              status: "solved",
              policyVersion: 1,
              gains: [{ entryId: plan.entries[0]!.id, gainDb: -3.2, atBound: "max" }],
              joins: [],
              profiles: [],
              blocking: null,
              unknownJoins: [],
              applied: options?.apply === true,
            }) satisfies GainPlanResult & { applied: boolean },
        );
        runtime.workflows.canRun = () => true;
        runtime.workflows.kick();
        // Two real repair renders run through the pipeline: allow time.
        await expect
          .poll(() => runtime.workflows.get(row.id).status, { timeout: 60_000 })
          .toBe("failed");
        const done = runtime.workflows.get(row.id);
        expect(done.loudnessRepairs).toHaveLength(2);
        expect(done.renderJobIds).toHaveLength(3);
        expect(done.issues.some((issue) => issue.code === "LOUDNESS_REPAIR_BUDGET_EXHAUSTED")).toBe(
          true,
        );
        expect(done.result?.verified).toBe(false);
      },
    );

    it("leaves already-good output untouched (no repair attempts)", async () => {
      const { runtime, row } = await checkStageFixture("loud-good");
      vi.spyOn(runtime.service, "checkRender").mockImplementation((id) =>
        Promise.resolve(checkResult(id, { ok: true, joins: [] })),
      );
      const solve = vi.spyOn(runtime.service, "solvePlanSequenceGains");
      runtime.workflows.canRun = () => true;
      runtime.workflows.kick();
      await expect.poll(() => runtime.workflows.get(row.id).status).toBe("succeeded");
      const done = runtime.workflows.get(row.id);
      expect(done.loudnessRepairs).toBeUndefined();
      expect(done.renderJobIds).toHaveLength(1);
      expect(solve).not.toHaveBeenCalled();
      expect(done.result?.verified).toBe(true);
    });

    it("rolls back plan mutations when preview rejects remedies and never triggers repair on non-loudness failures", async () => {
      // 1. Preview-rejected window remedy restores the original transition
      //    duration on the saved plan (never leaves rejected edits behind).
      const { runtime, row, plan } = await checkStageFixture("loud-rollback");
      const originalDurationMs = plan.entries[0]!.transitionToNext!.durationMs;
      vi.spyOn(runtime.service, "checkRender").mockImplementation((id) =>
        Promise.resolve(checkResult(id, { ok: false, joins: [loudnessFailingJoin(0)] })),
      );
      vi.spyOn(runtime.service, "solvePlanSequenceGains").mockImplementation(
        (_setPlanId: string, options?: { apply?: boolean }) =>
          ({
            status: "solved",
            policyVersion: 1,
            gains: plan.entries.map((entry) => ({
              entryId: entry.id,
              gainDb: entry.gainDb,
              atBound: "none",
            })),
            joins: [],
            profiles: [],
            blocking: null,
            unknownJoins: [],
            applied: options?.apply === true,
          }) satisfies GainPlanResult & { applied: boolean },
      );
      runtime.workflows.canRun = () => true;
      runtime.workflows.kick();
      await expect
        .poll(() => runtime.workflows.get(row.id).status, { timeout: 60_000 })
        .toBe("failed");
      const restored = runtime.service.getSetPlan(row.planId!).entries[0]!.transitionToNext!;
      expect(restored.durationMs).toBe(originalDurationMs);

      // 2. When interior silence ALSO fails, loudness repair does not run.
      const nonLoud = await checkStageFixture("loud-non-loudness");
      vi.spyOn(nonLoud.runtime.service, "checkRender").mockImplementation((id) =>
        Promise.resolve(
          checkResult(id, {
            ok: false,
            interiorSilence: [{ startMs: 2_000, endMs: 4_000, durationMs: 2_000 }],
            joins: [loudnessFailingJoin(0)],
          }),
        ),
      );
      const solveSpy = vi.spyOn(nonLoud.runtime.service, "solvePlanSequenceGains");
      nonLoud.runtime.workflows.canRun = () => true;
      nonLoud.runtime.workflows.kick();
      await expect
        .poll(() => nonLoud.runtime.workflows.get(nonLoud.row.id).status, { timeout: 30_000 })
        .toBe("failed");
      expect(solveSpy).not.toHaveBeenCalled();
      expect(nonLoud.runtime.workflows.get(nonLoud.row.id).loudnessRepairs).toBeUndefined();
    });

    it("promotes deferred listen files only after checkRender verifies (L05)", async () => {
      const { runtime, config, row, plan } = await checkStageFixture("loud-promote");
      const outputRoot = config.outputRoot;
      const rendersDir = path.join(outputRoot, "renders");
      await mkdir(rendersDir, { recursive: true });
      const friendlyAbs = path.join(rendersDir, "repair-fixture-mix.flac");
      const stagedRel = `renders/${row.renderJobId}.listen.flac`;
      const stagedAbs = path.join(outputRoot, stagedRel);
      await writeFile(friendlyAbs, Buffer.from("PRIOR-VERIFIED-LISTEN"));
      await writeFile(stagedAbs, Buffer.from("NEW-CANDIDATE-LISTEN"));
      // Mark the job as deferred-listen with staged manifest path.
      const storedJob = runtime.renderJobs.findById(row.renderJobId!)!;
      runtime.db
        .prepare(
          `UPDATE render_jobs SET status = 'succeeded', params_json = ?, manifest_json = ? WHERE id = ?`,
        )
        .run(
          JSON.stringify({ ...storedJob.params, deferListenPublish: true }),
          JSON.stringify({
            schemaVersion: 1,
            rendererVersion: "6.14.2",
            applicationVersion: "0.5.0",
            renderJobId: row.renderJobId,
            setPlanId: plan.id,
            setPlanContentHash: "h",
            kind: "full",
            outputFormat: "flac",
            outputSampleRateHz: 48_000,
            outputChannels: 2,
            outputDurationMs: 15_000,
            outputChecksumSha256: "abc",
            integratedLufs: -14,
            truePeakDb: -1,
            loudnessTargetLufs: -14,
            truePeakCeilingDb: -1,
            ffmpegVersion: "test",
            ffprobeVersion: "test",
            staticGainDb: 0,
            limiterApplied: false,
            stretchEngine: "none",
            invocation: "",
            tracks: [],
            warnings: [],
            listenRootRelativePath: stagedRel,
            createdAt: new Date().toISOString(),
          }),
          row.renderJobId,
        );
      vi.spyOn(runtime.service, "getRenderStatus").mockReturnValue({
        ...storedJob,
        status: "succeeded",
        outputRootRelativePath: "renders/master.flac",
        listenRootRelativePath: stagedRel,
      });
      // First: failing check must NOT overwrite the prior verified listen file.
      vi.spyOn(runtime.service, "checkRender").mockImplementationOnce((id) =>
        Promise.resolve(
          checkResult(id, {
            ok: false,
            interiorSilence: [{ startMs: 1_000, endMs: 2_500, durationMs: 1_500 }],
          }),
        ),
      );
      runtime.workflows.canRun = () => true;
      runtime.workflows.kick();
      await expect.poll(() => runtime.workflows.get(row.id).status).toBe("failed");
      expect((await readFile(friendlyAbs)).toString()).toBe("PRIOR-VERIFIED-LISTEN");
      expect(runtime.workflows.get(row.id).result?.listen).toBeNull();

      // Second: once verified, promoteVerifiedListen atomically promotes staged -> friendly.
      const promoted = await runtime.service.promoteVerifiedListen(row.renderJobId!);
      expect(promoted).toMatch(/^renders\/.+\.flac$/);
      expect(promoted).not.toContain(".listen.flac");
      const promotedAbs = path.join(outputRoot, promoted!);
      expect((await readFile(promotedAbs)).toString()).toBe("NEW-CANDIDATE-LISTEN");
    });
  });
});
