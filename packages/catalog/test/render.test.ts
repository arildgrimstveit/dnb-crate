import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig, ResolvedJoinContext, SetPlanV1 } from "@dnb-crate/domain";
import {
  AUDIO_ENGINE_ID,
  DSP_ANALYZER_NAME,
  DSP_ANALYZER_VERSION,
  LOUDNESS_MEASUREMENT_POLICY_ID,
  RENDERER_VERSION,
} from "@dnb-crate/domain";
import { createFakeFfmpegRunner, ProcessRunError, sha256Json } from "@dnb-crate/audio-renderer";

import { createCatalogRuntime, writeSineWav } from "../src/index.ts";
import { analysisToTimeline, buildEntries } from "../src/planning/timeline.ts";

function testConfig(root: string): AppConfig {
  return {
    databasePath: path.join(root, "catalog.sqlite"),
    libraryRoots: [path.join(root, "library")],
    outputRoot: path.join(root, "output"),
    logLevel: "error",
    supportedExtensions: [".wav", ".flac", ".mp3", ".m4a", ".aiff", ".aif"],
  };
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function seededLibrary() {
  const root = path.join(
    os.tmpdir(),
    `dnb-render-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const library = path.join(root, "library");
  const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
  // S12/F10 fixture lifecycle: close AND remove the scratch root.
  cleanups.push(async () => {
    await catalog.close();
    await rm(root, { recursive: true, force: true });
  });
  const aPath = path.join(library, "alpha.wav");
  const bPath = path.join(library, "bravo.wav");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(library, { recursive: true });
  await writeSineWav(aPath, { title: "Alpha", artist: "A", durationMs: 8000 });
  await writeSineWav(bPath, { title: "Bravo", artist: "B", durationMs: 8000 });
  await catalog.service.scanLibrary();
  const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
  const alpha = tracks.find((track) => track.title === "Alpha")!;
  const bravo = tracks.find((track) => track.title === "Bravo")!;
  const plan = saveTwoTrackPlan(catalog, alpha.id, bravo.id);
  return { catalog, plan, aPath, bPath, alpha, bravo, root };
}

function saveTwoTrackPlan(
  catalog: ReturnType<typeof createCatalogRuntime>,
  startId: string,
  endId: string,
): SetPlanV1 {
  const start = catalog.repository.findById(startId)!;
  const end = catalog.repository.findById(endId)!;
  const transitionId = crypto.randomUUID();
  const plan: SetPlanV1 = {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    name: "Fixture mix",
    targetDurationMs: 15_000,
    targetBpm: 174,
    requestedArc: [
      { atFraction: 0, targetEnergy: 3 },
      { atFraction: 1, targetEnergy: 6 },
    ],
    entries: [
      {
        id: crypto.randomUUID(),
        trackId: start.id,
        order: 0,
        sourceStartMs: 0,
        sourceEndMs: start.durationMs,
        timelineStartMs: 0,
        playbackRate: 1,
        gainDb: 0,
        transitionToNext: {
          id: transitionId,
          type: "crossfade",
          durationMs: 1000,
          outgoingCuePointId: null,
          incomingCuePointId: null,
          parameters: { purpose: "fixture" },
        },
      },
      {
        id: crypto.randomUUID(),
        trackId: end.id,
        order: 1,
        sourceStartMs: 0,
        sourceEndMs: end.durationMs,
        timelineStartMs: start.durationMs - 1000,
        playbackRate: 1,
        gainDb: 0,
        transitionToNext: null,
      },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  catalog.setPlans.save(plan, 1, {
    seed: 1,
    selected: [],
    rejected: [],
    harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
  });
  return plan;
}

describe("render jobs", () => {
  it("queues a full render, completes, and keeps source bytes unchanged", async () => {
    const { catalog, plan, aPath, root } = await seededLibrary();
    const before = createHash("sha256")
      .update(await readFile(aPath))
      .digest("hex");
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    expect(started.job.status === "queued" || started.job.status === "running").toBe(true);
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    expect(done.outputFormat).toBe("flac");
    expect(done.outputRootRelativePath).toMatch(/^renders\/[0-9a-f-]{36}\.flac$/);
    expect(done.outputRootRelativePath).not.toMatch(/^[A-Za-z]:\\/);
    expect(done.listenRootRelativePath).toBe("renders/fixture-mix.flac");
    expect(done.listenFileName).toBe("fixture-mix.flac");
    expect(done.listenRootRelativePath).not.toBe(done.outputRootRelativePath);
    const listenAbs = path.join(root, "output", "renders", "fixture-mix.flac");
    await expect(readFile(listenAbs)).resolves.toBeInstanceOf(Buffer);
    const manifest = catalog.service.getRenderManifest(done.id);
    expect(manifest.listenRootRelativePath).toBe("renders/fixture-mix.flac");
    expect(manifest.listenBitDepth).toBe(16);
    expect(manifest.tracks).toHaveLength(2);
    expect(manifest.outputFormat).toBe("flac");
    expect(manifest.outputChecksumSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.invocation).not.toContain("alpha.wav");
    const after = createHash("sha256")
      .update(await readFile(aPath))
      .digest("hex");
    expect(after).toBe(before);
    const checked = await catalog.service.checkRender(done.id);
    expect(checked.ok).toBe(true);
    expect(checked.interiorSilence).toEqual([]);
    expect(checked.joins).toHaveLength(1);
    const review = {
      renderJobId: done.id,
      outputChecksum: manifest.outputChecksumSha256,
      accepted: true,
      quote: "An accepted fixture hour",
    };
    expect(() =>
      catalog.service.recordHourFeedback({ ...review, outputChecksum: "0".repeat(64) }),
    ).toThrow("checksum");
    const feedback = catalog.service.recordHourFeedback(review);
    expect(catalog.service.recordHourFeedback(review).id).toBe(feedback.id);
    expect(catalog.service.reportSetPlanQuality(plan.id).userAccepted).toBe(true);
    catalog.service.updateSetPlan({
      setPlanId: plan.id,
      setTrim: { entryId: plan.entries[0]!.id, sourceStartMs: 100, sourceEndMs: 8000 },
    });
    expect(catalog.service.reportSetPlanQuality(plan.id).userAccepted).toBe(false);
    expect(catalog.service.listHourFeedback(done.id)[0]?.accepted).toBe(true);
  });

  it("rejects a changed fingerprint until rescan", async () => {
    const { catalog, plan, aPath } = await seededLibrary();
    await writeFile(aPath, Buffer.concat([await readFile(aPath), Buffer.from("x")]));
    await expect(catalog.service.startSetRender({ setPlanId: plan.id })).rejects.toMatchObject({
      code: "INVALID_SET_PLAN",
    });
    const validation = await catalog.service.validateSavedSetPlan(plan.id);
    expect(
      validation.renderReadiness?.issues.some((issue) => issue.code === "FINGERPRINT_MISMATCH"),
    ).toBe(true);
  });

  it("rejects a queued render when an interior edit changes the bytes (F4a)", async () => {
    // Same-size interior edit: the head/tail fingerprint is unchanged, so a
    // rescan keeps the live row matching — only the frozen full-content
    // hash can reject the stale queued job.
    const { catalog, plan, aPath } = await seededLibrary();
    const first = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done1 = await catalog.service.waitForRenderJob(first.job.id, 15_000);
    expect(done1.status).toBe("succeeded");
    const frozenRequest = catalog.renderJobs.findById(first.job.id)!.params.request!;
    const evidenceRows = Object.values(frozenRequest.evidence);
    expect(
      evidenceRows.some((row) => row && typeof row === "object" && "sourceContentSha256" in row),
    ).toBe(true);

    const bytes = await readFile(aPath);
    expect(bytes.length).toBeGreaterThan(256 * 1024);
    const edited = Buffer.from(bytes);
    const mid = Math.floor(edited.length / 2);
    edited[mid] = (edited[mid] ?? 0) ^ 0xff;
    await writeFile(aPath, edited);
    await catalog.service.scanLibrary();

    const staleId = crypto.randomUUID();
    catalog.renderJobs.insertQueued({
      id: staleId,
      kind: "full",
      setPlanId: plan.id,
      params: { request: frozenRequest },
    });
    const stale = await catalog.service.waitForRenderJob(staleId, 15_000);
    expect(stale.status).toBe("failed");
    expect(stale.errorCode).toBe("AUDIO_FILE_UNAVAILABLE");
    expect(stale.errorMessage).toMatch(/queued/);
  });

  it("rejects an interior edit that preserves size and mtime (R8)", async () => {
    // The queue-time hash cache is keyed by path+size+mtime+head/tail
    // fingerprint. This edit changes none of those, so the cache entry from
    // the first render stays valid-looking — only reading the actual bytes
    // at execution time can catch the change.
    const { catalog, plan, aPath } = await seededLibrary();
    // Pin mtime to whole milliseconds: stat reports 100ns fractions on
    // NTFS that utimes rounds off, so a stat→utimes round trip of the
    // original timestamp is not exact. A whole-ms value restores exactly,
    // which is what the stale cache hit requires.
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);
    await utimes(aPath, pinned, pinned);
    const first = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done1 = await catalog.service.waitForRenderJob(first.job.id, 15_000);
    expect(done1.status).toBe("succeeded");
    const frozenRequest = catalog.renderJobs.findById(first.job.id)!.params.request!;

    const bytes = await readFile(aPath);
    const edited = Buffer.from(bytes);
    const mid = Math.floor(edited.length / 2);
    edited[mid] = (edited[mid] ?? 0) ^ 0xff;
    await writeFile(aPath, edited);
    // Restore the pinned mtime so the cache key matches the pre-edit entry.
    await utimes(aPath, pinned, pinned);

    const staleId = crypto.randomUUID();
    catalog.renderJobs.insertQueued({
      id: staleId,
      kind: "full",
      setPlanId: plan.id,
      params: { request: frozenRequest },
    });
    const stale = await catalog.service.waitForRenderJob(staleId, 15_000);
    expect(stale.status).toBe("failed");
    expect(stale.errorCode).toBe("AUDIO_FILE_UNAVAILABLE");
    expect(stale.errorMessage).toMatch(/queued/);
  });

  it("still renders a queued job after identical bytes move (F4a)", async () => {
    const { catalog, plan, aPath } = await seededLibrary();
    const first = await catalog.service.startSetRender({ setPlanId: plan.id });
    await catalog.service.waitForRenderJob(first.job.id, 15_000);
    const frozenRequest = catalog.renderJobs.findById(first.job.id)!.params.request!;
    const { rename } = await import("node:fs/promises");
    await rename(aPath, aPath.replace("alpha.wav", "alpha-moved.wav"));
    await catalog.service.scanLibrary();

    const movedId = crypto.randomUUID();
    catalog.renderJobs.insertQueued({
      id: movedId,
      kind: "full",
      setPlanId: plan.id,
      params: { request: frozenRequest },
    });
    const moved = await catalog.service.waitForRenderJob(movedId, 15_000);
    expect(moved.status).toBe("succeeded");
  });

  it("keeps the legacy live-row policy for requests without a frozen hash (F4a)", async () => {
    const { catalog, plan, aPath } = await seededLibrary();
    const first = await catalog.service.startSetRender({ setPlanId: plan.id });
    await catalog.service.waitForRenderJob(first.job.id, 15_000);
    const legacyRequest = structuredClone(
      catalog.renderJobs.findById(first.job.id)!.params.request!,
    );
    for (const row of Object.values(legacyRequest.evidence)) {
      if (row && typeof row === "object" && "present" in row) {
        delete row.sourceContentSha256;
      }
    }
    // Same-size interior edit keeps the cheap fingerprint — the legacy
    // policy cannot see it and the job still renders (documented legacy
    // behavior; requests frozen after F4a carry the strong identity).
    const bytes = await readFile(aPath);
    const edited = Buffer.from(bytes);
    const mid = Math.floor(edited.length / 2);
    edited[mid] = (edited[mid] ?? 0) ^ 0xff;
    await writeFile(aPath, edited);

    const legacyId = crypto.randomUUID();
    catalog.renderJobs.insertQueued({
      id: legacyId,
      kind: "full",
      setPlanId: plan.id,
      params: { request: legacyRequest },
    });
    const legacy = await catalog.service.waitForRenderJob(legacyId, 15_000);
    expect(legacy.status).toBe("succeeded");
  });

  it("labels audio verification scope and per-mode unmeasured reasons accurately (R6)", async () => {
    const { catalog, plan } = await seededLibrary();
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");

    const fast = await catalog.service.checkRender(done.id);
    // The scope block names what the verifier actually measures (R6).
    expect(fast.audioVerification).toEqual({
      mode: "fast",
      scope: "source-decks",
      probedJoins: [],
      attemptedJoins: [],
      measuredJoins: [],
    });
    // A crossfade join has no aligned decks to probe: the reason says so
    // instead of the stale "not implemented" default.
    const join = fast.joins[0]!;
    expect(join.audioStatus).toBe("unmeasured");
    expect(join.audioUnmeasuredReason).toBe("source-deck probe not applicable: no aligned decks");
    expect(fast.warnings.join("\n")).toMatch(/source-deck audio unmeasured/);

    const off = await catalog.service.checkRender(done.id, undefined, {
      audioVerification: "off",
    });
    // With the mode disabled, that is the reason — for every join.
    expect(off.audioVerification).toEqual({
      mode: "off",
      scope: "source-decks",
      probedJoins: [],
      attemptedJoins: [],
      measuredJoins: [],
    });
    expect(off.joins[0]!.audioUnmeasuredReason).toBe(
      "source-deck probe off (audioVerification=off)",
    );
  });

  it("re-encodes the listen copy with bounded dither compensation (CI flake fix)", async () => {
    // Reproduction of the diagnosed intermittent first-mix failure: the
    // 16-bit dithered listen measures -0.90 dBTP against the -1.00 ceiling
    // while the master legitimately sits at it. The listen must be
    // re-encoded once with a compensating attenuation (before the dither
    // stage) and must then MEET the ceiling - not be withheld.
    const root = path.join(
      os.tmpdir(),
      `dnb-listen-dither-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    let listenMeasurements = 0;
    const runner = createFakeFfmpegRunner({
      probeDurationSec: 16,
      eburForInput: (input: string) => {
        if (!input.endsWith(".partial.flac")) return undefined;
        listenMeasurements += 1;
        return listenMeasurements === 1
          ? { integratedLufs: -14.2, truePeakDb: -0.9 }
          : { integratedLufs: -14.2, truePeakDb: -1.05 };
      },
    });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { processRunner: runner });
    cleanups.push(() => catalog.close());
    const aPath = path.join(library, "alpha.wav");
    const bPath = path.join(library, "bravo.wav");
    await writeSineWav(aPath, { title: "Alpha", artist: "A", durationMs: 8000 });
    await writeSineWav(bPath, { title: "Bravo", artist: "B", durationMs: 8000 });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const plan = saveTwoTrackPlan(catalog, tracks[0]!.id, tracks[1]!.id);
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    // The retry ran and its measurement gates the deliverable.
    expect(listenMeasurements).toBe(2);
    expect(done.listenRootRelativePath).not.toBeNull();
    const manifest = catalog.service.getRenderManifest(done.id);
    expect(manifest.listenTruePeakDb).not.toBeNull();
    expect(manifest.listenTruePeakDb!).toBeLessThanOrEqual(-1.0);
    // Overshoot 0.10 dB + 0.05 margin.
    expect(manifest.listenDitherCompensationDb).toBeCloseTo(-0.15, 2);
    expect(done.warnings.join(" ")).not.toMatch(/Listen copy withheld/);
  });

  it("still withholds the listen copy when the overshoot exceeds the dither bound", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-listen-bad-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const runner = createFakeFfmpegRunner({
      probeDurationSec: 16,
      eburForInput: (input: string) =>
        input.endsWith(".partial.flac")
          ? { integratedLufs: -14.2, truePeakDb: -0.2 } // 0.8 dB over: a real problem
          : undefined,
    });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { processRunner: runner });
    cleanups.push(() => catalog.close());
    const aPath = path.join(library, "alpha.wav");
    const bPath = path.join(library, "bravo.wav");
    await writeSineWav(aPath, { title: "Alpha", artist: "A", durationMs: 8000 });
    await writeSineWav(bPath, { title: "Bravo", artist: "B", durationMs: 8000 });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const plan = saveTwoTrackPlan(catalog, tracks[0]!.id, tracks[1]!.id);
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    // The master is fine; the listen is honestly withheld with the reason.
    expect(done.status).toBe("succeeded");
    expect(done.listenRootRelativePath).toBeNull();
    expect(done.warnings.join(" ")).toMatch(/Listen copy withheld/);
  });

  it("a preserved-timestamp interior edit invalidates the preview cache (S8)", async () => {
    // The reproduced defect: preview freezing used the queue-time hash
    // cache (size/mtime/head-tail keyed), so an interior edit preserving
    // size and mtime produced the SAME frozen request and cache key - the
    // next preview returned the OLD artifact (succeeded, old path, cloned
    // job) without ever reaching the execution hash check.
    const { catalog, plan, aPath } = await seededLibrary();
    const transitionId = plan.entries[0]!.transitionToNext!.id;
    const first = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    const done = await catalog.service.waitForRenderJob(first.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    const firstPath = done.outputRootRelativePath;

    // Pin mtime to whole ms, flip one middle byte, restore mtime: the weak
    // cache key is unchanged but the content differs.
    const { stat, utimes } = await import("node:fs/promises");
    const before = await stat(aPath);
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);
    await utimes(aPath, pinned, pinned);
    const bytes = await readFile(aPath);
    const edited = Buffer.from(bytes);
    const mid = Math.floor(edited.length / 2);
    edited[mid] = (edited[mid] ?? 0) ^ 0xff;
    await writeFile(aPath, edited);
    await utimes(aPath, pinned, pinned);
    void before;

    const second = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    // NOT a stale cache hit: the fresh-hash freeze changes the cache key,
    // so a NEW job runs and renders the CURRENT bytes (a cache clone would
    // return the OLD artifact path). The edit is interior-only; the
    // head/tail fingerprint the catalog row carries still matches, so the
    // render itself is legitimate — it is the STALE HIT that was the bug.
    expect(second.job.status === "queued" || second.job.status === "running").toBe(true);
    const secondDone = await catalog.service.waitForRenderJob(second.job.id, 15_000);
    expect(secondDone.status).toBe("succeeded");
    expect(secondDone.id).not.toBe(first.job.id);
    expect(secondDone.outputRootRelativePath).not.toBe(firstPath);
  });

  it("anchors the version-2 preview incoming deck at the piecewise join position (Q03/Q08)", async () => {
    // Roadmap reproduced defect: preview hydration computed the incoming
    // timeline anchor with the whole-window stretch formula (sliced source
    // length / rate), but version-2 geometry is piecewise - native body plus
    // a stretched overlap tail. With this fixture (200 s source, 32-bar
    // phrase overlap at 174, outgoing rate 174/175) the correct anchor is
    // 11,034.483 ms (the native body before the join); the whole-window
    // formula supplied 11,097.899 ms, placing every incoming event
    // 63.417 ms late. 06371da made the band graph honor the supplied
    // anchor, so the preview CALLER must supply the piecewise one.
    const root = path.join(
      os.tmpdir(),
      `dnb-q03-preview-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(library, { recursive: true });
    const aPath = path.join(library, "alpha.wav");
    const bPath = path.join(library, "bravo.wav");
    await writeSineWav(aPath, { title: "Alpha", artist: "A", durationMs: 200_000 });
    await writeSineWav(bPath, { title: "Bravo", artist: "B", durationMs: 200_000 });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const alpha = tracks.find((track) => track.title === "Alpha")!;
    const bravo = tracks.find((track) => track.title === "Bravo")!;

    const overlap = Math.round((128 * 60_000) / 174); // 32 bars at 174 BPM
    const transitionId = crypto.randomUUID();
    const plan: SetPlanV1 = {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      name: "q03-preview-anchor",
      targetDurationMs: 300_000,
      targetBpm: 174,
      requestedArc: [
        { atFraction: 0, targetEnergy: 5 },
        { atFraction: 1, targetEnergy: 5 },
      ],
      entries: [
        {
          id: crypto.randomUUID(),
          trackId: alpha.id,
          order: 0,
          sourceStartMs: 0,
          sourceEndMs: 198_500,
          timelineStartMs: 0,
          playbackRate: 174 / 175,
          gainDb: 0,
          transitionToNext: {
            id: transitionId,
            type: "phrase_mix",
            durationMs: overlap,
            outgoingCuePointId: null,
            incomingCuePointId: null,
            parameters: {
              targetBpm: 174,
              rateRegionsVersion: 2,
              // Fully resolved pin: render-time alignment must not move the
              // windows, so the anchor under test is exactly the hydrated one.
              recipeVersion: 1,
              downbeatOffsetMs: 0,
              alignmentMode: "bar",
              alignmentPeriodMs: Number(((60_000 / 174) * 4).toFixed(3)),
            },
          },
        },
        {
          id: crypto.randomUUID(),
          trackId: bravo.id,
          order: 1,
          sourceStartMs: 0,
          sourceEndMs: 198_500,
          timelineStartMs: 198_500,
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: null,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    catalog.setPlans.save(plan, 1, {
      seed: 1,
      selected: [],
      rejected: [],
      harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
    });

    const preview = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
      allowLowConfidence: true,
    });
    const done = await catalog.service.waitForRenderJob(preview.job.id, 30_000);
    expect(done.status).toBe("succeeded");
    const manifest = catalog.service.getRenderManifest(done.id);
    const incomingTrack = manifest.tracks[1]!;
    // Piecewise join anchor: the native body (8 bars of preview context at
    // 174) that precedes the stretched overlap. Whole-window division
    // supplied 11,097.899 - 63.417 ms late.
    expect(incomingTrack.timelineStartMs).toBeCloseTo(11_034.483, 1);
  });

  it("previews render under job-owned staging and publish only under the claim (Q01)", async () => {
    // The shared cache path must never be the render target: concurrent
    // jobs with one cache key would collide on the artifact AND its
    // intermediates, and a deposed owner finishing late could clobber a
    // successor's entry. Previews render under cache/previews/staging/{job}
    // and the cache entry is created only by the claim-guarded rename.
    const root = path.join(
      os.tmpdir(),
      `dnb-q01-staging-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    const { createFakeFfmpegRunner } = await import("@dnb-crate/audio-renderer");
    const base = createFakeFfmpegRunner({ probeDurationSec: 15 });
    let mixOutputPath: string | null = null;
    let releaseMix: (() => void) | null = null;
    const mixGate = new Promise<void>((resolve) => {
      releaseMix = resolve;
    });
    let sawMix = false;
    const catalog = createCatalogRuntime(testConfig(root), undefined, {
      processRunner: {
        run: async (request) => {
          const args = request.args.map(String);
          const isMix =
            (args.includes("-filter_complex") || args.includes("-filter_complex_script")) &&
            args.includes("-i");
          if (isMix) {
            sawMix = true;
            mixOutputPath = args.at(-1) ?? null;
            await mixGate;
          }
          return base.run(request);
        },
      },
    });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(library, { recursive: true });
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
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 10 }).tracks;
    const alpha = tracks.find((item) => item.title === "Alpha")!;
    const bravo = tracks.find((item) => item.title === "Bravo")!;
    const transitionId = crypto.randomUUID();
    const plan: SetPlanV1 = {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      name: "q01-staging",
      targetDurationMs: 15_000,
      targetBpm: 174,
      requestedArc: [
        { atFraction: 0, targetEnergy: 3 },
        { atFraction: 1, targetEnergy: 6 },
      ],
      entries: [
        {
          id: crypto.randomUUID(),
          trackId: alpha.id,
          order: 0,
          sourceStartMs: 0,
          sourceEndMs: 8000,
          timelineStartMs: 0,
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: {
            id: transitionId,
            type: "crossfade",
            durationMs: 1000,
            outgoingCuePointId: null,
            incomingCuePointId: null,
            parameters: { purpose: "fixture" },
          },
        },
        {
          id: crypto.randomUUID(),
          trackId: bravo.id,
          order: 1,
          sourceStartMs: 0,
          sourceEndMs: 8000,
          timelineStartMs: 8000,
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: null,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    catalog.setPlans.save(plan, 1, {
      seed: 1,
      selected: [],
      rejected: [],
      harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
    });

    const started = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    // Wait for the mix invocation to be captured and gated.
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (sawMix) {
          clearInterval(timer);
          resolve();
        }
      }, 10);
    });
    // The render target is the JOB-OWNED staging path, never the shared
    // cache entry (pre-fix: this IS the cache path).
    expect(mixOutputPath).toContain(path.join("cache", "previews", "staging"));
    expect(mixOutputPath).toContain(started.job.id);
    expect(mixOutputPath).not.toMatch(/[\\/]previews[\\/][^.]+\.flac$/);

    // Takeover recovery deposes the owner mid-render, then the render
    // finishes: publication must be refused and the staged copy cleaned.
    catalog.renderJobs.failRunningAsInterrupted();
    (releaseMix as unknown as () => void)();
    const done = await catalog.service.waitForRenderJob(started.job.id, 30_000);
    expect(done.status).toBe("failed");
    // No cache entry was created by the deposed owner, and no staged file
    // survived its job (the finally cleanup races waitForRenderJob's poll).
    const cacheDir = path.join(root, "output", "cache", "previews");
    const stagingDir = path.join(cacheDir, "staging");
    const cacheEntries = await readdir(cacheDir);
    expect(cacheEntries).toEqual(["staging"]);
    await expect
      .poll(async () => readdir(stagingDir).catch(() => [] as string[]), { timeout: 5_000 })
      .toEqual([]);
  });

  it("a resolved-join contract alone pins placement; without it the renderer re-aligns (Q03 retirement)", async () => {
    // Corpus-derived discrimination: an incoming window placed ~40 ms off
    // its own beat grid is HEALED by render-time alignment - unless the
    // join carries resolution evidence. The stamped resolved-join context
    // is that evidence on its own, with no legacy recipeVersion flag.
    const root = path.join(
      os.tmpdir(),
      `dnb-q03-retire-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    await writeSineWav(path.join(library, "alpha.wav"), {
      title: "Alpha",
      artist: "A",
      durationMs: 60_000,
    });
    await writeSineWav(path.join(library, "bravo.wav"), {
      title: "Bravo",
      artist: "B",
      durationMs: 60_000,
    });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 10 }).tracks;
    const alpha = tracks.find((item) => item.title === "Alpha")!;
    const bravo = tracks.find((item) => item.title === "Bravo")!;
    const beat = 60_000 / 174;
    const beats: number[] = [];
    for (let k = 0; k < 160; k++) beats.push(Number((k * beat).toFixed(3)));
    const gridFor = (id: string) => {
      catalog.analyses.upsert({
        trackId: id,
        analyzerName: DSP_ANALYZER_NAME,
        analyzerVersion: "3.13.0",
        bpm: 174,
        bpmConfidence: 0.95,
        bpmRaw: 174,
        referenceBpm: null,
        beatTimesMs: beats,
        downbeatTimesMs: beats.filter((_, i) => i % 4 === 0),
        gridRejected: false,
        gridRejectionReason: null,
        gridSource: "analyzed",
        musicalKey: null,
        keyConfidence: null,
        keyMode: null,
        camelotKey: null,
        tempoStability: 0.95,
        downbeatConfidence: 0.9,
        integratedLufs: null,
        truePeakDb: null,
        lowBandEnergy: null,
        midBandEnergy: null,
        highBandEnergy: null,
        waveformSummary: null,
        beatAnchorMs: null,
        descriptors: null,
        engineRuntimeMs: 1,
        analyzedAt: new Date().toISOString(),
        suggestedCues: [],
        sections: [],
      });
    };
    gridFor(alpha.id);
    gridFor(bravo.id);

    const overlap = Math.round(4 * 4 * beat); // 4 bars at 174 = 5,517 ms
    // 16 beats = 5517 ms is ON the grid; +40 ms is deliberately off it.
    const incomingStart = 5517 + 40;
    const { resolveJoinInputs } = await import("@dnb-crate/domain");
    const alphaRow = catalog.repository.findById(alpha.id)!;
    const bravoRow = catalog.repository.findById(bravo.id)!;
    const buildPlan = (withContract: boolean): SetPlanV1 => {
      const resolution = resolveJoinInputs({
        outgoingEntryId: "entry-out",
        incomingEntryId: "entry-in",
        transitionId: "join-retire",
        geometry: {
          outgoingSourceStartMs: 0,
          outgoingSourceEndMs: 10_500,
          incomingSourceStartMs: incomingStart,
          incomingSourceEndMs: 16_000,
          joinOutputAnchorMs: 4_983,
          overlapMs: overlap,
          outgoingRate: 1,
          incomingRate: 1,
          phraseBarCount: 16,
        },
        outgoingDurationMs: alphaRow.durationMs,
        incomingDurationMs: bravoRow.durationMs,
        alignment: {
          mode: "bar",
          periodMs: 4 * beat,
          downbeatOffsetMs: 0,
          onsetLockBeats: null,
          confidence: null,
          coverage: null,
        },
        evidence: {
          outgoingFingerprint: alphaRow.fileFingerprint ?? "",
          incomingFingerprint: bravoRow.fileFingerprint ?? "",
          analyzerVersion: "3.13.0",
          gridSource: "analyzed",
        },
        treatment: { type: "phrase_mix", params: { targetBpm: 174, barCount: 8 } },
        gain: { gainDb: 0, source: "derived" },
      });
      expect(resolution.status).toBe("resolved");
      type Bag = Record<string, number | string | boolean | ResolvedJoinContext>;
      const parameters = {} as Bag;
      parameters.targetBpm = 174;
      parameters.barCount = 16;
      parameters.mixOutMs = 10_500 - overlap;
      parameters.mixInMs = incomingStart;
      parameters.incomingTrackId = bravo.id;
      parameters.alignmentMode = "bar";
      parameters.alignmentPeriodMs = Number((4 * beat).toFixed(3));
      if (withContract) {
        parameters.resolvedJoin = (resolution as { context: ResolvedJoinContext }).context;
      }
      return {
        schemaVersion: 1,
        id: crypto.randomUUID(),
        name: `q03-retire-${withContract}`,
        targetDurationMs: 120_000,
        targetBpm: 174,
        requestedArc: [
          { atFraction: 0, targetEnergy: 5 },
          { atFraction: 1, targetEnergy: 5 },
        ],
        entries: [
          {
            id: crypto.randomUUID(),
            trackId: alpha.id,
            order: 0,
            sourceStartMs: 0,
            sourceEndMs: 10_500,
            timelineStartMs: 0,
            playbackRate: 1,
            gainDb: 0,
            transitionToNext: {
              id: crypto.randomUUID(),
              type: "phrase_mix",
              durationMs: overlap,
              outgoingCuePointId: null,
              incomingCuePointId: null,
              parameters,
            },
          },
          {
            id: crypto.randomUUID(),
            trackId: bravo.id,
            order: 1,
            sourceStartMs: incomingStart,
            sourceEndMs: 16_000,
            timelineStartMs: 10_500 - overlap,
            playbackRate: 1,
            gainDb: 0,
            transitionToNext: null,
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    };

    // With the contract (and NO recipeVersion): placement is honored.
    const pinned = buildPlan(true);
    expect(pinned.entries[0]!.transitionToNext!.parameters.resolvedJoin).toBeTruthy();
    expect(pinned.entries[0]!.transitionToNext!.parameters.recipeVersion).toBeUndefined();
    catalog.setPlans.save(pinned, 1, {
      seed: 1,
      selected: [],
      rejected: [],
      harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
    });
    const pinnedRender = await catalog.service.startSetRender({
      setPlanId: pinned.id,
      allowLowConfidence: true,
    });
    const pinnedDone = await catalog.service.waitForRenderJob(pinnedRender.job.id, 30_000);
    expect(pinnedDone.status).toBe("succeeded");
    const pinnedManifest = catalog.service.getRenderManifest(pinnedDone.id);
    expect(pinnedManifest.tracks[1]!.sourceStartMs).toBe(incomingStart);

    // Without resolution evidence: render-time alignment heals the
    // off-grid placement - proving the contract test discriminates.
    const unpinned = buildPlan(false);
    catalog.setPlans.save(unpinned, 1, {
      seed: 1,
      selected: [],
      rejected: [],
      harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
    });
    const unpinnedRender = await catalog.service.startSetRender({
      setPlanId: unpinned.id,
      allowLowConfidence: true,
    });
    const unpinnedDone = await catalog.service.waitForRenderJob(unpinnedRender.job.id, 30_000);
    expect(unpinnedDone.status).toBe("succeeded");
    const unpinnedManifest = catalog.service.getRenderManifest(unpinnedDone.id);
    expect(unpinnedManifest.tracks[1]!.sourceStartMs).not.toBe(incomingStart);
  });

  it("reports cache hits as succeeded with their artifact at enqueue (S4)", async () => {
    // The reproduced defect: a cache hit was reported as "queued" with a
    // null artifact because the service discarded startPreview's returned
    // status and output path. A non-waiting client saw the wrong lifecycle.
    const { catalog, plan } = await seededLibrary();
    const transitionId = plan.entries[0]!.transitionToNext!.id;
    const first = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    await catalog.service.waitForRenderJob(first.job.id, 15_000);
    const second = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    expect(second.job.status).toBe("succeeded");

    const compared = await catalog.service.compareTransitionVariants({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    const cached = compared.variants.filter((v) => v.jobId != null);
    expect(cached.length).toBeGreaterThan(0);
    for (const variant of cached) {
      expect(variant.status).toBe("succeeded");
      expect(variant.outputRootRelativePath).not.toBeNull();
      expect(variant.errorCode).toBeNull();
    }
  });

  it("comparison reports the stored variant infeasible when entries drift from the stamped contract (Q03 slice 3)", async () => {
    // Q03/T5: feasibility for a SAVED join is evaluated against its frozen
    // resolved-join contract. When the entries are edited so the contract
    // no longer describes them, the stored variant must report infeasible
    // with the drift reason and enqueue NOTHING - instead of previewing a
    // silently clamped or re-derived window.
    const { catalog, plan } = await seededLibrary();
    const transition = plan.entries[0]!.transitionToNext!;
    const outgoingEntry = plan.entries[0]!;
    const incomingEntry = plan.entries[1]!;
    const { resolveJoinInputs } = await import("@dnb-crate/domain");
    const alphaRow = catalog.repository.findById(outgoingEntry.trackId)!;
    const bravoRow = catalog.repository.findById(incomingEntry.trackId)!;
    const resolution = resolveJoinInputs({
      outgoingEntryId: outgoingEntry.id,
      incomingEntryId: incomingEntry.id,
      transitionId: transition.id,
      geometry: {
        outgoingSourceStartMs: outgoingEntry.sourceStartMs,
        outgoingSourceEndMs: outgoingEntry.sourceEndMs,
        incomingSourceStartMs: incomingEntry.sourceStartMs,
        incomingSourceEndMs: incomingEntry.sourceEndMs,
        joinOutputAnchorMs: incomingEntry.timelineStartMs,
        overlapMs: transition.durationMs,
        outgoingRate: outgoingEntry.playbackRate,
        incomingRate: incomingEntry.playbackRate,
        phraseBarCount: null,
      },
      outgoingDurationMs: alphaRow.durationMs,
      incomingDurationMs: bravoRow.durationMs,
      alignment: {
        mode: "bar",
        periodMs: (4 * 60_000) / 174,
        downbeatOffsetMs: 0,
        onsetLockBeats: null,
        confidence: null,
        coverage: null,
      },
      evidence: {
        outgoingFingerprint: alphaRow.fileFingerprint ?? "",
        incomingFingerprint: bravoRow.fileFingerprint ?? "",
        analyzerVersion: null,
        gridSource: null,
      },
      treatment: { type: transition.type, params: { purpose: "fixture" } },
      gain: { gainDb: outgoingEntry.gainDb, source: "derived" },
    });
    expect(resolution.status).toBe("resolved");
    const stamped = plan;
    stamped.entries[0]!.transitionToNext = {
      ...transition,
      parameters: {
        ...transition.parameters,
        resolvedJoin: (resolution as { context: ResolvedJoinContext }).context,
      },
    };
    catalog.setPlans.save(stamped, 1, {
      seed: 1,
      selected: [],
      rejected: [],
      harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
    });

    // Sanity: with entries matching the contract, the stored variant
    // enqueues normally.
    const intact = await catalog.service.compareTransitionVariants({
      setPlanId: stamped.id,
      transitionId: transition.id,
    });
    const intactStored = intact.variants.find((v) => v.isStored)!;
    expect(intactStored.jobId).not.toBeNull();

    // Drift: trim the incoming window so the contract no longer fits.
    const drifted = structuredClone(stamped);
    drifted.entries[1]!.sourceStartMs = incomingEntry.sourceStartMs + 500;
    catalog.setPlans.save(drifted, 1, {
      seed: 1,
      selected: [],
      rejected: [],
      harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
    });
    const compared = await catalog.service.compareTransitionVariants({
      setPlanId: drifted.id,
      transitionId: transition.id,
    });
    const stored = compared.variants.find((v) => v.isStored)!;
    expect(stored.feasible).toBe(false);
    expect(stored.jobId).toBeNull();
    expect(stored.blockers.some((b) => b.includes("entries-drifted-from-contract"))).toBe(true);
  });

  it("counts abstention as attempted but not measured (T6)", async () => {
    // The fake runner's deck decodes produce sparse kick-band onsets on
    // plain sine fixtures, so the probe ABSTAINS on an aligned join — the
    // exact case where coverage previously counted it as measured.
    const { catalog, plan, alpha, bravo } = await seededLibrary();
    void alpha;
    void bravo;
    const now = new Date().toISOString();
    const upsertGrid = (trackId: string, beatTimesMs: number[], downbeatTimesMs: number[]) => {
      catalog.analyses.upsert({
        trackId,
        analyzerName: DSP_ANALYZER_NAME,
        analyzerVersion: DSP_ANALYZER_VERSION,
        bpm: 174,
        bpmConfidence: 0.9,
        bpmRaw: 174,
        referenceBpm: null,
        beatTimesMs,
        downbeatTimesMs,
        gridRejected: false,
        gridRejectionReason: null,
        gridSource: "analyzed",
        musicalKey: null,
        keyConfidence: null,
        keyMode: null,
        camelotKey: null,
        tempoStability: null,
        downbeatConfidence: 0.9,
        integratedLufs: null,
        truePeakDb: null,
        lowBandEnergy: null,
        midBandEnergy: null,
        highBandEnergy: null,
        waveformSummary: null,
        beatAnchorMs: null,
        descriptors: null,
        engineRuntimeMs: 1,
        analyzedAt: now,
        suggestedCues: [],
        sections: [],
      });
    };
    const tracks = catalog.service.searchTracks({ limit: 10 }).tracks;
    const alphaRow = catalog.repository.findById(tracks[0]!.id)!;
    const bravoRow = catalog.repository.findById(tracks[1]!.id)!;
    upsertGrid(
      alphaRow.id,
      Array.from({ length: 21 }, (_, i) => 80 + i * 345),
      Array.from({ length: 6 }, (_, i) => 80 + i * 4 * 345),
    );
    upsertGrid(
      bravoRow.id,
      Array.from({ length: 27 }, (_, i) => i * 345),
      Array.from({ length: 7 }, (_, i) => i * 4 * 345),
    );
    catalog.service.updateSetPlan({
      setPlanId: plan.id,
      setTransition: {
        entryId: plan.entries[0]!.id,
        type: "phrase_mix",
        durationMs: 1000,
        parameters: {
          barCount: 16,
          targetBpm: 174,
          downbeatOffsetMs: 400,
          mixOutMs: 6_000,
          mixInMs: 400,
        },
      },
    });
    const started = await catalog.service.startSetRender({
      setPlanId: plan.id,
      allowLowConfidence: true,
    });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    const checked = await catalog.service.checkRender(done.id, undefined, {
      audioVerification: "full",
    });
    const join = checked.joins[0]!;
    expect(join.sourceDeckProbe).not.toBeNull();
    if (join.audioStatus === "unmeasured") {
      // T6: the abstaining join is ATTEMPTED but NOT measured — the gap
      // between the two sets is the visible abstention.
      expect(checked.audioVerification.attemptedJoins).toContain(0);
      expect(checked.audioVerification.measuredJoins).not.toContain(0);
    } else {
      // A measured verdict belongs to both sets.
      expect(checked.audioVerification.measuredJoins).toContain(0);
    }
  });

  it("returns a cached preview for an identical second request", async () => {
    const { catalog, plan } = await seededLibrary();
    const transitionId = plan.entries[0]!.transitionToNext!.id;
    const first = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    await catalog.service.waitForRenderJob(first.job.id, 15_000);
    const second = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    expect(second.job.status).toBe("succeeded");
    expect(second.warnings.some((text) => /cached/i.test(text))).toBe(true);
    expect(second.job.outputRootRelativePath).toBe(
      catalog.service.getRenderStatus(first.job.id).outputRootRelativePath,
    );
    expect(second.job.listenRootRelativePath).toBeNull();
  });

  it.each(["local", "remote", "shutdown"])(
    "cancels a running job through %s and settles before SQLite closes",
    async (mode) => {
      const root = path.join(
        os.tmpdir(),
        `dnb-cancel-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      );
      const library = path.join(root, "library");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(library, { recursive: true });
      let aborted = false;
      const fake = createFakeFfmpegRunner({ hangUntilAbort: true });
      const catalog = createCatalogRuntime(testConfig(root), undefined, {
        processRunner: {
          run(request) {
            request.abortSignal?.addEventListener(
              "abort",
              () => {
                aborted = true;
              },
              { once: true },
            );
            return fake.run(request);
          },
        },
      });
      cleanups.push(() => catalog.close());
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
      await catalog.service.scanLibrary();
      const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
      const plan = saveTwoTrackPlan(
        catalog,
        tracks.find((track) => track.title === "Alpha")!.id,
        tracks.find((track) => track.title === "Bravo")!.id,
      );
      const started = await catalog.service.startSetRender({ setPlanId: plan.id });
      await new Promise((resolve) => setTimeout(resolve, 80));
      if (mode === "shutdown") {
        await catalog.close();
        expect(aborted).toBe(true);
        expect(catalog.db.open).toBe(false);
        const reader = createCatalogRuntime(testConfig(root), undefined, { passive: true });
        try {
          expect(reader.service.getRenderStatus(started.job.id).status).toBe("cancelled");
        } finally {
          await reader.close();
        }
        return;
      }
      if (mode === "remote") {
        const remote = createCatalogRuntime(testConfig(root), undefined, { passive: true });
        try {
          remote.service.cancelRenderJob(started.job.id, true);
          await expect.poll(() => aborted).toBe(true);
          expect(catalog.service.getRenderStatus(started.job.id).status).toBe("cancelled");
        } finally {
          await remote.close();
        }
        return;
      }
      const cancelled = catalog.service.cancelRenderJob(started.job.id, true);
      expect(cancelled.cancelled).toBe(true);
      const done = await catalog.service.waitForRenderJob(started.job.id, 10_000);
      expect(done.status).toBe("cancelled");
    },
  );

  it("fails start when FFmpeg is missing", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-noff-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, {
      processRunner: {
        run() {
          return Promise.reject(new ProcessRunError("spawn ffmpeg ENOENT", { code: "ENOENT" }));
        },
      },
    });
    cleanups.push(() => catalog.close());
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
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const plan = saveTwoTrackPlan(
      catalog,
      tracks.find((track) => track.title === "Alpha")!.id,
      tracks.find((track) => track.title === "Bravo")!.id,
    );
    await expect(catalog.service.startSetRender({ setPlanId: plan.id })).rejects.toMatchObject({
      code: "FFMPEG_UNAVAILABLE",
    });
  });

  it("marks running jobs interrupted after a simulated restart", async () => {
    const { catalog, plan } = await seededLibrary();
    catalog.renderJobs.insertQueued({
      id: crypto.randomUUID(),
      kind: "full",
      setPlanId: plan.id,
    });
    const runningId = crypto.randomUUID();
    catalog.renderJobs.insertQueued({
      id: runningId,
      kind: "full",
      setPlanId: plan.id,
    });
    catalog.renderJobs.claimNextQueued();
    catalog.renderJobs.claimNextQueued();
    const interrupted = catalog.renderJobs.failRunningAsInterrupted();
    expect(interrupted).toBeGreaterThanOrEqual(1);
    expect(catalog.service.getRenderStatus(runningId).errorCode).toBe("RENDER_INTERRUPTED");
    expect(catalog.service.getRenderStatus(runningId).retryable).toBe(true);
  });

  it("writes alignmentMode on the manifest for an aligned pair", async () => {
    const { catalog, plan, alpha, bravo } = await seededLibrary();
    const now = new Date().toISOString();
    const barMs = (4 * 60_000) / 174;
    for (const trackId of [alpha.id, bravo.id]) {
      catalog.analyses.upsert({
        trackId,
        analyzerName: DSP_ANALYZER_NAME,
        analyzerVersion: DSP_ANALYZER_VERSION,
        bpm: 174,
        bpmConfidence: 0.9,
        bpmRaw: 174,
        beatTimesMs: [0, 345, 689, 1034],
        downbeatTimesMs: [0, barMs, barMs * 2],
        gridRejected: false,
        gridRejectionReason: null,
        musicalKey: "Fm",
        keyConfidence: 0.7,
        keyMode: "minor",
        camelotKey: "4A",
        tempoStability: 0.8,
        downbeatConfidence: 0.8,
        integratedLufs: null,
        truePeakDb: null,
        lowBandEnergy: null,
        midBandEnergy: null,
        highBandEnergy: null,
        waveformSummary: null,
        beatAnchorMs: null,
        descriptors: null,
        engineRuntimeMs: 1,
        analyzedAt: now,
        suggestedCues: [],
        sections: [],
      });
    }
    catalog.service.updateSetPlan({
      setPlanId: plan.id,
      setTransition: {
        entryId: plan.entries[0]!.id,
        type: "phrase_mix",
        durationMs: 1000,
        parameters: { barCount: 16, targetBpm: 174 },
      },
    });
    const started = await catalog.service.startSetRender({
      setPlanId: plan.id,
      allowLowConfidence: true,
    });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    const manifest = catalog.service.getRenderManifest(done.id);
    expect(manifest.tracks[1]?.alignmentMode).toBe("bar");
    expect(manifest.tracks[1]?.alignmentPeriodMs).toBeCloseTo(barMs, 5);
    expect(manifest.automation?.some((event) => event.target === "outgoing_mid")).toBe(true);
    expect(manifest.rendererVersion).toBe(RENDERER_VERSION);
    const rating = catalog.service.rateTransition({
      renderJobId: done.id,
      transitionId: manifest.tracks[0]!.transitionId!,
      note: "Exact heard join",
    });
    expect(rating.recipeFingerprint).toMatch(/^v2:[a-f0-9]{64}$/);
    expect(rating.outgoingTrackId).toBe(manifest.tracks[0]!.trackId);
    expect(rating.overall).toBe("not_assessed");
    expect(() =>
      catalog.service.rateTransition({
        renderJobId: done.id,
        transitionId: manifest.tracks[0]!.transitionId!,
        outgoingTrackId: "wrong",
      }),
    ).toThrow("disagree");
    expect(manifest.joinEvidence).toHaveLength(1);
    expect(manifest.joinEvidence?.[0]?.outgoingBeatsMs.length).toBeGreaterThan(0);
    const checked = await catalog.service.checkRender(done.id);
    expect(checked.joins[0]?.evidenceSource).toBe("frozen-manifest");
    expect(checked.joins[0]?.residualKind).toBe("stored-grid-consistency");
    catalog.analyses.upsert({
      trackId: alpha.id,
      analyzerName: DSP_ANALYZER_NAME,
      analyzerVersion: DSP_ANALYZER_VERSION,
      bpm: 174,
      bpmConfidence: 0.9,
      bpmRaw: 174,
      beatTimesMs: [80, 425, 769, 1114],
      downbeatTimesMs: [80, barMs + 80],
      gridRejected: false,
      gridRejectionReason: null,
      musicalKey: "Fm",
      keyConfidence: 0.7,
      keyMode: "minor",
      camelotKey: "4A",
      tempoStability: 0.8,
      downbeatConfidence: 0.8,
      integratedLufs: null,
      truePeakDb: null,
      lowBandEnergy: null,
      midBandEnergy: null,
      highBandEnergy: null,
      waveformSummary: null,
      beatAnchorMs: null,
      descriptors: null,
      engineRuntimeMs: 1,
      analyzedAt: now,
      suggestedCues: [],
      sections: [],
    });
    const again = await catalog.service.checkRender(done.id);
    expect(again.joins[0]?.storedGridResidualMs).toBe(checked.joins[0]?.storedGridResidualMs);
    expect(again.joins[0]?.evidenceSource).toBe("frozen-manifest");
  });

  it("projects stored grids from the placed start when the offset is baked in", async () => {
    // F1 (repository review 2026-10-08): the manifest stores PLACED source
    // coordinates. A planned aligned join persists the baked incoming window
    // (buildEntries) plus the alignment offset as transition metadata
    // (chooseTransition parameters) — the renderer skips re-application for
    // those recipe-version-1 transitions. Alpha's downbeat grid sits ~400 ms
    // late against bravo's at the join, so the persisted bravo window starts
    // at 400 with downbeatOffsetMs 400 recorded. The checker must read ~0
    // residual: re-applying the recorded offset double-counts it.
    const root = path.join(os.tmpdir(), `dnb-place-${crypto.randomUUID()}`);
    const library = path.join(root, "library");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, {
      useFakeFfmpeg: true,
    });
    cleanups.push(() => catalog.close());
    await writeSineWav(path.join(library, "alpha.wav"), {
      title: "Alpha",
      artist: "A",
      durationMs: 8000,
    });
    // The fake renderer always measures a 15 s master; bravo is 10 s so the
    // trimmed plan (7 s + 9 s - 1 s overlap) lands inside the 1 s tolerance.
    await writeSineWav(path.join(library, "bravo.wav"), {
      title: "Bravo",
      artist: "B",
      durationMs: 10_000,
    });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const alpha = tracks.find((track) => track.title === "Alpha")!;
    const bravo = tracks.find((track) => track.title === "Bravo")!;
    const plan = saveTwoTrackPlan(catalog, alpha.id, bravo.id);
    const now = new Date().toISOString();
    const upsertGrid = (trackId: string, beatTimesMs: number[], downbeatTimesMs: number[]) => {
      catalog.analyses.upsert({
        trackId,
        analyzerName: DSP_ANALYZER_NAME,
        analyzerVersion: DSP_ANALYZER_VERSION,
        bpm: 174,
        bpmConfidence: 0.9,
        bpmRaw: 174,
        beatTimesMs,
        downbeatTimesMs,
        gridRejected: false,
        gridRejectionReason: null,
        musicalKey: "Fm",
        keyConfidence: 0.7,
        keyMode: "minor",
        camelotKey: "4A",
        tempoStability: 0.8,
        downbeatConfidence: 0.9,
        integratedLufs: null,
        truePeakDb: null,
        lowBandEnergy: null,
        midBandEnergy: null,
        highBandEnergy: null,
        waveformSummary: null,
        beatAnchorMs: null,
        descriptors: null,
        engineRuntimeMs: 1,
        analyzedAt: now,
        suggestedCues: [],
        sections: [],
      });
    };
    // Consistent 174-ish grids (bar = 4 × 345 ms), alpha anchored 80 ms late.
    upsertGrid(
      alpha.id,
      Array.from({ length: 21 }, (_, i) => 80 + i * 345),
      Array.from({ length: 6 }, (_, i) => 80 + i * 4 * 345),
    );
    upsertGrid(
      bravo.id,
      Array.from({ length: 27 }, (_, i) => i * 345),
      Array.from({ length: 7 }, (_, i) => i * 4 * 345),
    );
    // Persist the join exactly as the planner would: alpha's overlap starts
    // at 6000 (window end 7000, overlap 1000), bravo's window baked +400 by
    // bakeWindowAlignment, offset recorded in the transition parameters.
    catalog.service.updateSetPlan({
      setPlanId: plan.id,
      setTrim: { entryId: plan.entries[0]!.id, sourceStartMs: 0, sourceEndMs: 7_000 },
    });
    catalog.service.updateSetPlan({
      setPlanId: plan.id,
      setTrim: { entryId: plan.entries[1]!.id, sourceStartMs: 400, sourceEndMs: 9_400 },
    });
    catalog.service.updateSetPlan({
      setPlanId: plan.id,
      setTransition: {
        entryId: plan.entries[0]!.id,
        type: "phrase_mix",
        durationMs: 1000,
        parameters: {
          barCount: 16,
          targetBpm: 174,
          downbeatOffsetMs: 400,
          mixOutMs: 6_000,
          mixInMs: 400,
        },
      },
    });
    const started = await catalog.service.startSetRender({
      setPlanId: plan.id,
      allowLowConfidence: true,
    });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    const manifest = catalog.service.getRenderManifest(done.id);
    // Join alignment metadata lives on the outgoing manifest track.
    expect(manifest.tracks[0]?.downbeatOffsetMs).toBe(400);
    // The placed incoming start carries the baked offset.
    expect(manifest.tracks[1]?.sourceStartMs).toBe(400);
    const checked = await catalog.service.checkRender(done.id);
    expect(checked.joins[0]?.evidenceSource).toBe("frozen-manifest");
    expect(checked.joins[0]?.storedGridResidualMs).not.toBeNull();
    expect(Math.abs(checked.joins[0]?.storedGridResidualMs ?? 99)).toBeLessThan(20);
    expect(checked.ok).toBe(true);
    // S9 stage 1: the probe's full provenance is exposed on the join row -
    // intervals, evidence counts, the verifier's numbers - and the probed
    // bytes were verified against the render's frozen content hash.
    const probe = checked.joins[0]?.sourceDeckProbe;
    expect(probe).not.toBeNull();
    expect(probe?.mode).toBe("fast");
    expect(probe?.sourceIdentity).toBe("verified");
    expect(probe?.outgoingInterval.durationMs).toBeGreaterThan(0);
    expect(probe?.incomingInterval.durationMs).toBeGreaterThan(0);
    expect(probe?.outgoingOnsetCount).toBeGreaterThanOrEqual(0);
    expect(probe?.verification.status).toMatch(/pass|review|fail|unmeasured/);
    expect(checked.audioVerification.attemptedJoins).toContain(0);

    // S9: after the file changes, the probe REFUSES to measure bytes that
    // are not the render's — identity mismatch abstains with the reason
    // instead of measuring the wrong audio.
    const sourcePath = catalog.repository.findById(alpha.id)!.filePath;
    const bytes = await readFile(sourcePath);
    const edited = Buffer.from(bytes);
    const mid = Math.floor(edited.length / 2);
    edited[mid] = (edited[mid] ?? 0) ^ 0xff;
    await writeFile(sourcePath, edited);
    const rechecked = await catalog.service.checkRender(done.id);
    const probe2 = rechecked.joins[0]?.sourceDeckProbe;
    expect(probe2?.sourceIdentity).toBe("mismatch");
    expect(rechecked.joins[0]?.audioStatus).toBe("unmeasured");
    expect(rechecked.joins[0]?.audioUnmeasuredReason).toMatch(/source changed since this render/);
    expect(rechecked.audioVerification.attemptedJoins).not.toContain(0);
  });

  it("fails a misaligned stored grid instead of clearing it with an inconclusive audio scan", async () => {
    // F2 step 1: bravo's beats sit 90 ms off its own downbeats, so the
    // downbeat alignment places the decks "aligned" while the beat trains
    // disagree by ~90 ms. The mixed-PCM scan cannot attribute decks and must
    // NOT act as proof of corrected alignment — the stored-grid failure and
    // ok=false stand, with the audio honestly reported as unmeasured.
    const { catalog, plan, alpha, bravo } = await seededLibrary();
    const now = new Date().toISOString();
    const upsertGrid = (trackId: string, beatTimesMs: number[], downbeatTimesMs: number[]) => {
      catalog.analyses.upsert({
        trackId,
        analyzerName: DSP_ANALYZER_NAME,
        analyzerVersion: DSP_ANALYZER_VERSION,
        bpm: 174,
        bpmConfidence: 0.9,
        bpmRaw: 174,
        beatTimesMs,
        downbeatTimesMs,
        gridRejected: false,
        gridRejectionReason: null,
        musicalKey: "Fm",
        keyConfidence: 0.7,
        keyMode: "minor",
        camelotKey: "4A",
        tempoStability: 0.8,
        downbeatConfidence: 0.9,
        integratedLufs: null,
        truePeakDb: null,
        lowBandEnergy: null,
        midBandEnergy: null,
        highBandEnergy: null,
        waveformSummary: null,
        beatAnchorMs: null,
        descriptors: null,
        engineRuntimeMs: 1,
        analyzedAt: now,
        suggestedCues: [],
        sections: [],
      });
    };
    upsertGrid(
      alpha.id,
      Array.from({ length: 21 }, (_, i) => i * 345),
      Array.from({ length: 6 }, (_, i) => i * 4 * 345),
    );
    // Beats 90 ms late relative to bravo's downbeat grid: aligning downbeats
    // leaves the beat trains ~90 ms apart — a wrong-grid defect.
    upsertGrid(
      bravo.id,
      Array.from({ length: 22 }, (_, i) => 90 + i * 345),
      Array.from({ length: 6 }, (_, i) => i * 4 * 345),
    );
    catalog.service.updateSetPlan({
      setPlanId: plan.id,
      setTrim: { entryId: plan.entries[0]!.id, sourceStartMs: 0, sourceEndMs: 7_000 },
      setTransition: {
        entryId: plan.entries[0]!.id,
        type: "phrase_mix",
        durationMs: 1000,
        parameters: { barCount: 16, targetBpm: 174 },
      },
    });
    const started = await catalog.service.startSetRender({
      setPlanId: plan.id,
      allowLowConfidence: true,
    });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    const checked = await catalog.service.checkRender(done.id);
    const join = checked.joins[0]!;
    expect(join.evidenceSource).toBe("frozen-manifest");
    expect(Math.abs(join.storedGridResidualMs ?? 0)).toBeGreaterThan(40);
    expect(join.audioStatus).toBe("unmeasured");
    expect(join.audioUnmeasuredReason).not.toBeNull();
    expect(checked.failures.some((text) => /stored-grid residual/.test(text))).toBe(true);
    expect(checked.ok).toBe(false);
    // Diagnostic scratch files must not survive the check (unique per
    // invocation; concurrent checks cannot collide on one name).
    const leftovers = (await readdir(path.dirname(checked.outputPath))).filter((name) =>
      name.includes(".phase4-"),
    );
    expect(leftovers).toEqual([]);
  });

  it("keeps a rendered plan ready when the configured root is an alias of the scanned files", async () => {
    // Windows smoke lane catch (October 2026): the scanner stores
    // realpath()'d track paths, but readiness compared them against bare
    // path.resolve(config.libraryRoots). Any root whose configured form
    // differs from its real path — an 8.3 short name (C:\Users\RUNNER~1),
    // a junction, a symlink — placed every track "outside the library
    // roots" and refused every render. Both sides must resolve the same
    // way.
    const root = path.join(
      os.tmpdir(),
      `dnb-alias-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const realLibrary = path.join(root, "real-library");
    const aliasLibrary = path.join(root, "alias-library");
    await mkdir(realLibrary, { recursive: true });
    await symlink(realLibrary, aliasLibrary, process.platform === "win32" ? "junction" : "dir");
    const catalog = createCatalogRuntime(
      {
        ...testConfig(root),
        libraryRoots: [aliasLibrary],
      },
      undefined,
      { useFakeFfmpeg: true },
    );
    cleanups.push(() => catalog.close());
    await writeSineWav(path.join(realLibrary, "alpha.wav"), {
      title: "Alpha",
      artist: "A",
      durationMs: 8000,
    });
    await writeSineWav(path.join(realLibrary, "bravo.wav"), {
      title: "Bravo",
      artist: "B",
      durationMs: 8000,
    });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const alpha = tracks.find((track) => track.title === "Alpha")!;
    const bravo = tracks.find((track) => track.title === "Bravo")!;
    const plan = saveTwoTrackPlan(catalog, alpha.id, bravo.id);
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");
  });

  it("renders a queued preview from the frozen plan after trims change", async () => {
    const root = path.join(os.tmpdir(), `dnb-freeze-${crypto.randomUUID()}`);
    const library = path.join(root, "library");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(library, { recursive: true });
    const fake = createFakeFfmpegRunner();
    const hang = createFakeFfmpegRunner({ hangUntilAbort: true });
    let blockFirst = true;
    const catalog = createCatalogRuntime(testConfig(root), undefined, {
      processRunner: {
        run(request) {
          if (blockFirst) {
            return hang.run(request);
          }
          return fake.run(request);
        },
      },
    });
    cleanups.push(() => catalog.close());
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
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const plan = saveTwoTrackPlan(
      catalog,
      tracks.find((track) => track.title === "Alpha")!.id,
      tracks.find((track) => track.title === "Bravo")!.id,
    );
    const originalStart = plan.entries[0]!.sourceStartMs;
    const originalEnd = plan.entries[0]!.sourceEndMs;
    const blocking = await catalog.service.startSetRender({ setPlanId: plan.id });
    await expect
      .poll(() => catalog.service.getRenderStatus(blocking.job.id).status)
      .toBe("running");
    const preview = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId: plan.entries[0]!.transitionToNext!.id,
      windowMs: 30_000,
    });
    expect(preview.job.status).toBe("queued");
    catalog.service.updateSetPlan({
      setPlanId: plan.id,
      setTrim: { entryId: plan.entries[0]!.id, sourceStartMs: 400, sourceEndMs: 8000 },
    });
    blockFirst = false;
    catalog.service.cancelRenderJob(blocking.job.id, true);
    const done = await catalog.service.waitForRenderJob(preview.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    const manifest = catalog.service.getRenderManifest(done.id);
    expect(manifest.tracks[0]?.sourceStartMs).toBe(originalStart);
    expect(manifest.tracks[0]?.sourceEndMs).toBe(originalEnd);
    expect(catalog.service.getSetPlan(plan.id).entries[0]?.sourceStartMs).toBe(400);
  });

  it("fails a full hour-length render when probed duration misses the plan", async () => {
    const { catalog, plan } = await seededLibrary();
    const longPlan: SetPlanV1 = {
      ...plan,
      entries: [
        {
          ...plan.entries[0]!,
          sourceEndMs: 200_000,
        },
        {
          ...plan.entries[1]!,
          sourceEndMs: 200_000,
          timelineStartMs: 199_000,
        },
      ],
    };
    const jobId = crypto.randomUUID();
    catalog.renderJobs.insertQueued({
      id: jobId,
      kind: "full",
      setPlanId: plan.id,
      params: {
        request: {
          planContentHash: sha256Json(longPlan),
          plan: longPlan,
          evidence: {},
        },
      },
    });
    const done = await catalog.service.waitForRenderJob(jobId, 15_000);
    expect(done.status).toBe("failed");
    expect(done.errorMessage).toMatch(/tolerance 1000ms/);
    expect(done.outputRootRelativePath).toMatch(/^renders\//);
  });

  it("fails a short full render when probed duration misses the plan", async () => {
    const root = path.join(os.tmpdir(), `dnb-short-dur-${crypto.randomUUID()}`);
    const library = path.join(root, "library");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, {
      processRunner: createFakeFfmpegRunner({ probeDurationSec: 1 }),
    });
    cleanups.push(() => catalog.close());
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
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const plan = saveTwoTrackPlan(
      catalog,
      tracks.find((track) => track.title === "Alpha")!.id,
      tracks.find((track) => track.title === "Bravo")!.id,
    );
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("failed");
    expect(done.errorMessage).toMatch(/tolerance 1000ms/);
    expect(done.outputRootRelativePath).toMatch(/^renders\//);
  });

  it("renders a queued full mix from the frozen plan after the live plan becomes unready", async () => {
    const root = path.join(os.tmpdir(), `dnb-full-freeze-${crypto.randomUUID()}`);
    const library = path.join(root, "library");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(library, { recursive: true });
    const fake = createFakeFfmpegRunner({ probeDurationSec: 15 });
    const hang = createFakeFfmpegRunner({ hangUntilAbort: true });
    let blockFirst = true;
    const catalog = createCatalogRuntime(testConfig(root), undefined, {
      processRunner: {
        run(request) {
          if (blockFirst) {
            return hang.run(request);
          }
          return fake.run(request);
        },
      },
    });
    cleanups.push(() => catalog.close());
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
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const plan = saveTwoTrackPlan(
      catalog,
      tracks.find((track) => track.title === "Alpha")!.id,
      tracks.find((track) => track.title === "Bravo")!.id,
    );
    const originalStart = plan.entries[0]!.sourceStartMs;
    const blocking = await catalog.service.startSetRender({ setPlanId: plan.id });
    await expect
      .poll(() => catalog.service.getRenderStatus(blocking.job.id).status)
      .toBe("running");
    const stored = catalog.setPlans.findById(plan.id)!;
    catalog.setPlans.save(
      {
        ...stored.plan,
        qualityPolicy: "strict",
        targetDurationMs: 3_600_000,
        entries: stored.plan.entries.map((entry, index) =>
          index === 0 ? { ...entry, sourceStartMs: 400 } : entry,
        ),
      },
      stored.seed,
      stored.explanation,
    );
    expect(catalog.service.getSetPlan(plan.id).qualityPolicy).toBe("strict");
    expect(catalog.service.getSetPlan(plan.id).entries[0]?.sourceStartMs).toBe(400);
    expect(() => catalog.service.assertPlanReadyForRender(plan.id)).toThrow(/not ready/);
    blockFirst = false;
    catalog.service.cancelRenderJob(blocking.job.id, true);
    const frozenJob = catalog.renderJobs.findById(blocking.job.id);
    expect(frozenJob?.params.request?.plan.entries[0]?.sourceStartMs).toBe(originalStart);
    const rerun = catalog.renderJobs.insertQueued({
      id: crypto.randomUUID(),
      kind: "full",
      setPlanId: plan.id,
      params: {
        request: frozenJob!.params.request,
      },
    });
    const done = await catalog.service.waitForRenderJob(rerun.id, 15_000);
    expect(done.status).toBe("succeeded");
    const manifest = catalog.service.getRenderManifest(done.id);
    expect(manifest.tracks[0]?.sourceStartMs).toBe(originalStart);
  });

  it("keeps frozen evidence and settings after reanalysis and config change", async () => {
    const { catalog, plan, alpha, root } = await seededLibrary();
    stubAnalysis(catalog, alpha.id, { bpm: 174, beatTimesMs: [0, 345, 690] });
    stubAnalysis(catalog, plan.entries[1]!.trackId, { bpm: 174, beatTimesMs: [0, 345, 690] });
    const transitionId = plan.entries[0]!.transitionToNext!.id;
    const first = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    const done = await catalog.service.waitForRenderJob(first.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    const firstKey = catalog.renderJobs.findById(done.id)?.cacheKey;
    expect(firstKey).toBeTruthy();
    const frozen = catalog.renderJobs.findById(done.id)?.params.request?.evidence[alpha.id];
    expect(frozen && "present" in frozen && frozen.present).toBe(true);
    expect(frozen && "bpm" in frozen ? frozen.bpm : null).toBe(174);
    expect(catalog.renderJobs.findById(done.id)?.params.request?.settings?.loudnessTargetLufs).toBe(
      -14,
    );
    expect(catalog.renderJobs.findById(done.id)?.params.request?.settings?.rendererVersion).toBe(
      RENDERER_VERSION,
    );
    expect(catalog.renderJobs.findById(done.id)?.params.request?.settings?.audioEngineId).toBe(
      AUDIO_ENGINE_ID,
    );

    const hit = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    expect(hit.job.status).toBe("succeeded");
    expect(catalog.renderJobs.findById(hit.job.id)?.cacheKey).toBe(firstKey);

    stubAnalysis(catalog, alpha.id, { bpm: 160, beatTimesMs: [80, 999] });
    const afterAnalysis = await catalog.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    expect(catalog.renderJobs.findById(afterAnalysis.job.id)?.cacheKey).not.toBe(firstKey);
    const afterDone = await catalog.service.waitForRenderJob(afterAnalysis.job.id, 15_000);
    expect(afterDone.status).toBe("succeeded");
    expect(catalog.service.getRenderManifest(done.id).joinEvidence?.[0]?.outgoingBeatsMs).toEqual([
      0, 345, 690,
    ]);

    const restarted = createCatalogRuntime(
      { ...testConfig(root), loudnessTargetLufs: -18 },
      undefined,
      { useFakeFfmpeg: true, passive: true },
    );
    cleanups.push(() => restarted.close());
    const afterSettings = await restarted.service.createTransitionPreview({
      setPlanId: plan.id,
      transitionId,
      windowMs: 30_000,
    });
    expect(afterSettings.job.status).toBe("queued");
    expect(restarted.renderJobs.findById(afterSettings.job.id)?.cacheKey).not.toBe(firstKey);
    expect(
      restarted.renderJobs.findById(afterSettings.job.id)?.params.request?.settings
        ?.loudnessTargetLufs,
    ).toBe(-18);
  });

  it("fails a queued job whose frozen audio engine no longer matches", async () => {
    const { catalog, plan } = await seededLibrary();
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    const request = structuredClone(catalog.renderJobs.findById(done.id)!.params.request);
    request!.settings!.audioEngineId = "float-r3-lr4-join-v2";
    const rerun = catalog.renderJobs.insertQueued({
      id: crypto.randomUUID(),
      kind: "full",
      setPlanId: plan.id,
      params: { request },
    });
    const failed = await catalog.service.waitForRenderJob(rerun.id, 15_000);
    expect(failed.status).toBe("failed");
    expect(failed.errorMessage).toMatch(/incompatible with running/);
  });

  it("fails a queued job when the frozen Rubber Band executable is replaced", async () => {
    const root = path.join(os.tmpdir(), `dnb-r3-pin-${crypto.randomUUID()}`);
    const library = path.join(root, "library");
    const cli = path.join(root, "rubberband.exe");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(library, { recursive: true });
    await writeFile(cli, "rubberband-v1");
    const catalog = createCatalogRuntime(testConfig(root), undefined, {
      useFakeFfmpeg: true,
      rubberbandCliPath: cli,
    });
    cleanups.push(() => catalog.close());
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
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const plan = saveTwoTrackPlan(
      catalog,
      tracks.find((track) => track.title === "Alpha")!.id,
      tracks.find((track) => track.title === "Bravo")!.id,
    );
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    const frozen = catalog.renderJobs.findById(done.id)?.params.request?.settings;
    expect(frozen?.rubberbandCliPath).toBe(cli);
    expect(frozen?.rubberbandSha256).toMatch(/^[a-f0-9]{64}$/);
    await writeFile(cli, "rubberband-v2");
    const rerun = catalog.renderJobs.insertQueued({
      id: crypto.randomUUID(),
      kind: "full",
      setPlanId: plan.id,
      params: { request: catalog.renderJobs.findById(done.id)!.params.request },
    });
    const failed = await catalog.service.waitForRenderJob(rerun.id, 15_000);
    expect(failed.status).toBe("failed");
    expect(failed.errorMessage).toMatch(/replaced after queue/);
  });

  it("withholds the listen copy when its measured peak exceeds the ceiling", async () => {
    const root = path.join(os.tmpdir(), `dnb-listen-peak-${crypto.randomUUID()}`);
    const library = path.join(root, "library");
    const { mkdir, access } = await import("node:fs/promises");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, {
      processRunner: createFakeFfmpegRunner({
        probeDurationSec: 15,
        eburForInput: (inputPath) =>
          inputPath.replaceAll("\\", "/").includes("renders/fixture-mix.flac.")
            ? { truePeakDb: 0.8 }
            : undefined,
      }),
    });
    cleanups.push(() => catalog.close());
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
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const plan = saveTwoTrackPlan(
      catalog,
      tracks.find((track) => track.title === "Alpha")!.id,
      tracks.find((track) => track.title === "Bravo")!.id,
    );
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    expect(done.listenRootRelativePath).toBeNull();
    const manifest = catalog.service.getRenderManifest(done.id);
    expect(manifest.listenRootRelativePath).toBeUndefined();
    expect(manifest.listenBitDepth).toBeUndefined();
    expect(manifest.listenTruePeakDb).toBeCloseTo(0.8);
    expect(manifest.warnings.some((warning) => warning.includes("Listen copy withheld"))).toBe(
      true,
    );
    await expect(
      access(path.join(root, "output", "renders", "fixture-mix.flac")),
    ).rejects.toThrow();
  });
});

describe("L00 loudness-continuity delivery guard (19 October incident)", () => {
  // The reported handover measured -14.3 LUFS over the 10 s before the
  // blend and -20.8 LUFS over the 10 s after it (-6.5 LU) while its
  // whole-track planned arithmetic read exactly -5.0 LU — inside the
  // legacy 5 LU gate. The opener rose +4.5 LU in the same set. These
  // tests script the fake meter's per-frame CURVE (L05: one continuous
  // pass over the master) with the same shape, so the guard runs through
  // the real checkRender path.

  type IncidentScript = { before: number; after: number } | "empty" | null;

  function incidentRunner(state: { script: IncidentScript; curveRuns: number }) {
    return createFakeFfmpegRunner({
      // Two 30 s tracks with a 1 s blend -> 59 s master; the join sits
      // at 29 000 ms (overlap [29000, 30000)).
      probeDurationSec: 59,
      eburForInput: (inputPath, seekSec) => {
        const input = inputPath.replaceAll("\\", "/");
        if (seekSec != null || !input.includes("/renders/") || !input.endsWith(".flac")) {
          return undefined;
        }
        // During the render itself the script is null: render-time
        // measurements use the runner defaults. checkRender turns the
        // script on and the master is measured as one continuous curve.
        if (state.script === null) {
          return undefined;
        }
        if (state.script === "empty") {
          return { integratedLufs: null, truePeakDb: null, frames: [] };
        }
        state.curveRuns += 1;
        const frames: Array<{ timeMs: number; shortTermLufs: number | null }> = [];
        for (let t = 0; t < 59_000; t += 100) {
          frames.push({
            timeMs: t,
            shortTermLufs: t < 29_000 ? state.script.before : state.script.after,
          });
        }
        return { integratedLufs: state.script.before, truePeakDb: -1, frames };
      },
    });
  }

  function saveIncidentPlan(
    catalog: ReturnType<typeof createCatalogRuntime>,
    startId: string,
    endId: string,
    gains: { outgoingGainDb: number; incomingGainDb: number },
  ): SetPlanV1 {
    const start = catalog.repository.findById(startId)!;
    const end = catalog.repository.findById(endId)!;
    const plan: SetPlanV1 = {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      name: "Incident fixture mix",
      targetDurationMs: 59_000,
      targetBpm: 174,
      requestedArc: [
        { atFraction: 0, targetEnergy: 3 },
        { atFraction: 1, targetEnergy: 6 },
      ],
      entries: [
        {
          id: crypto.randomUUID(),
          trackId: start.id,
          order: 0,
          sourceStartMs: 0,
          sourceEndMs: start.durationMs,
          timelineStartMs: 0,
          playbackRate: 1,
          gainDb: gains.outgoingGainDb,
          transitionToNext: {
            id: crypto.randomUUID(),
            type: "crossfade",
            durationMs: 1000,
            outgoingCuePointId: null,
            incomingCuePointId: null,
            parameters: { purpose: "incident-fixture" },
          },
        },
        {
          id: crypto.randomUUID(),
          trackId: end.id,
          order: 1,
          sourceStartMs: 0,
          sourceEndMs: end.durationMs,
          timelineStartMs: start.durationMs - 1000,
          playbackRate: 1,
          gainDb: gains.incomingGainDb,
          transitionToNext: null,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    catalog.setPlans.save(plan, 1, {
      seed: 1,
      selected: [],
      rejected: [],
      harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
    });
    return plan;
  }

  async function renderIncident(
    gains: { outgoingGainDb: number; incomingGainDb: number },
    measurements: { before: number; after: number } | "empty",
    state: { script: IncidentScript; curveRuns: number } = { script: null, curveRuns: 0 },
  ) {
    const root = path.join(
      os.tmpdir(),
      `dnb-l00-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, {
      processRunner: incidentRunner(state),
    });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    await writeSineWav(path.join(library, "alpha.wav"), {
      title: "Alpha",
      artist: "A",
      durationMs: 30_000,
    });
    await writeSineWav(path.join(library, "bravo.wav"), {
      title: "Bravo",
      artist: "B",
      durationMs: 30_000,
    });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    // Whole-track summaries the planned gate reads: the fake meter's
    // default -14.2 LUFS for BOTH tracks, so the planned step is purely
    // the gain difference — exactly the incident's passing arithmetic.
    for (const track of tracks) {
      catalog.analyses.upsert({
        trackId: track.id,
        analyzerName: DSP_ANALYZER_NAME,
        analyzerVersion: DSP_ANALYZER_VERSION,
        bpm: 174,
        bpmConfidence: 0.9,
        bpmRaw: 174,
        beatTimesMs: Array.from({ length: 64 }, (_, i) => i * 345),
        downbeatTimesMs: [0, 1380],
        gridRejected: false,
        gridRejectionReason: null,
        musicalKey: "Fm",
        keyConfidence: 0.7,
        keyMode: "minor",
        camelotKey: "4A",
        tempoStability: 0.8,
        downbeatConfidence: 0.8,
        integratedLufs: -14.2,
        truePeakDb: -1.2,
        lowBandEnergy: null,
        midBandEnergy: null,
        highBandEnergy: null,
        waveformSummary: null,
        beatAnchorMs: null,
        // The frozen snapshot carries loudness through the descriptors
        // payload — that is where the manifest's planned LUFS come from.
        descriptors: {
          integratedLufs: -14.2,
          shortTermRmsDbfsMean: -15,
          shortTermRmsDbfsMax: -12,
          truePeakDb: -1.2,
          subBassRatio: 0.3,
          brightness: 0.4,
          onsetDensity: 2,
          dynamicRange: 0.4,
          dropIntensity: 0.5,
          suggestedEnergy: 4,
          waveformSummary: [],
          lowBandEnergy: null,
          midBandEnergy: null,
          highBandEnergy: null,
        },
        engineRuntimeMs: 1,
        analyzedAt: new Date().toISOString(),
        suggestedCues: [],
        sections: [],
      });
    }
    const plan = saveIncidentPlan(
      catalog,
      tracks.find((track) => track.title === "Alpha")!.id,
      tracks.find((track) => track.title === "Bravo")!.id,
      gains,
    );
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(started.job.id, 20_000);
    expect(done.status).toBe("succeeded");
    // Turn the curve script ON only for the check phase.
    state.script = measurements;
    const checked = await catalog.service.checkRender(done.id);
    return {
      checked,
      manifest: catalog.service.getRenderManifest(done.id),
      catalog,
      masterPath: path.resolve(root, "output", done.outputRootRelativePath!),
    };
  }

  it("rejects the -6.5 LU incident drop that passes the planned 5 LU gate", async () => {
    // Planned arithmetic: both sources store -14.2 LUFS; gains 0 / -5.0 ->
    // planned step exactly -5.0, which the legacy gate (> 5) accepts.
    const { checked } = await renderIncident(
      { outgoingGainDb: 0, incomingGainDb: -5.0 },
      { before: -14.3, after: -20.8 },
    );
    const join = checked.joins[0]!;
    expect(join.plannedLevelStepLu).toBe(-5);
    expect(join.levelStepLu).toBe(-6.5);
    expect(join.levelStepStatus).toBe("fail");
    expect(join.levelStepReason).toMatch(/severe loudness discontinuity/);
    expect(checked.levelCheck.blockedJoinOrders).toEqual([0]);
    expect(checked.ok).toBe(false);
    expect(checked.failures.join("\n")).toMatch(/join 0 .*severe/);
    // The measurement policy is recorded independently from the renderer.
    expect(checked.measurementPolicy).toBe(LOUDNESS_MEASUREMENT_POLICY_ID);
    expect(checked.levelCheck.policy).toBe(LOUDNESS_MEASUREMENT_POLICY_ID);
    expect(checked.measurementPolicy).not.toBe(RENDERER_VERSION);
    expect(checked.levelCheck.verifyBudgetLu).toBe(3);
    expect(checked.levelCheck.severeLu).toBe(4);
    // L05 detail: the anchors the verdict came from.
    expect(join.levelCheckDetail?.preAnchor.medianLufs).toBeCloseTo(-14.3, 1);
    expect(join.levelCheckDetail?.postAnchor.medianLufs).toBeCloseTo(-20.8, 1);
    expect(checked.verification.source).toBe("measured");
    expect(checked.verification.outputChecksumSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects the +4.5 LU opener rise (upward jumps fail too)", async () => {
    const { checked } = await renderIncident(
      { outgoingGainDb: 0, incomingGainDb: 0 },
      { before: -14.3, after: -9.8 },
    );
    const join = checked.joins[0]!;
    expect(join.plannedLevelStepLu).toBe(0);
    expect(join.levelStepLu).toBe(4.5);
    expect(join.levelStepStatus).toBe("fail");
    expect(checked.ok).toBe(false);
    expect(checked.levelCheck.blockedJoinOrders).toEqual([0]);
  });

  it("sends a 3-4 LU measured step to review and still blocks verification", async () => {
    const { checked } = await renderIncident(
      { outgoingGainDb: 0, incomingGainDb: 0 },
      { before: -14.3, after: -17.8 }, // -3.5 LU: review band under output-curve-v2
    );
    const join = checked.joins[0]!;
    expect(join.levelStepLu).toBe(-3.5);
    expect(join.levelStepStatus).toBe("review");
    expect(join.levelStepReason).toMatch(/verification budget/);
    expect(checked.ok).toBe(false);
    expect(checked.levelCheck.blockedJoinOrders).toEqual([0]);
  });

  it("passes the manual-adjustment control (-0.3 LU measured step)", async () => {
    const { checked } = await renderIncident(
      // The manual repair's gains moved to -4.5 / -1.5 dB; with equal
      // stored summaries that reads +3.0 LU planned — inside both gates —
      // and the measured endpoint step is -0.3 LU.
      { outgoingGainDb: -4.5, incomingGainDb: -1.5 },
      { before: -18.3, after: -18.6 },
    );
    const join = checked.joins[0]!;
    expect(join.levelStepLu).toBe(-0.3);
    expect(join.levelStepStatus).toBe("pass");
    expect(join.levelStepReason).toBeNull();
    expect(checked.levelCheck.blockedJoinOrders).toEqual([]);
    expect(checked.ok).toBe(true);
  });

  it("treats a missing endpoint measurement as review, never an automatic pass", async () => {
    const { checked } = await renderIncident({ outgoingGainDb: 0, incomingGainDb: 0 }, "empty");
    const join = checked.joins[0]!;
    expect(join.levelStepLu).toBeNull();
    expect(join.levelStepStatus).toBe("unmeasured");
    expect(join.levelStepReason).toMatch(/process failure/);
    expect(checked.ok).toBe(false);
    expect(checked.levelCheck.blockedJoinOrders).toEqual([0]);
    expect(checked.failures.join("\n")).toMatch(/level step unmeasured/);
    expect(checked.warnings.join("\n")).toMatch(/loudness curve unmeasured/);
  });

  it("carries the frozen predicted profile onto the manifest and reconciles it against the measurement", async () => {
    // L03 integration: a plan built with stored series carries a
    // predicted loudness profile in its resolved-join contract; the
    // manifest row freezes it at render time, and checkRender compares
    // predicted vs measured explicitly — no live catalog lookups for an
    // old render.
    const { catalog, plan: seedPlan } = await seededLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const storeSeries = (trackId: string, lufs: number) => {
      const hopMs = 100;
      const frames = 1_500;
      const values: number[] = Array.from({ length: frames }, () => lufs);
      catalog.analyses.saveLoudness(trackId, {
        hopMs,
        sourceIdentity: "ebur128/peak=true@test",
        shortTermLufs: values,
        momentaryLufs: values.map(() => null),
        coverage: 1,
        medianShortTermLufs: lufs,
        p10ShortTermLufs: lufs,
        p90ShortTermLufs: lufs,
        integratedLufs: lufs,
        truePeakDb: -3,
        contentHash: `${trackId}-hash`,
        firstFrameMs: 0,
        sourceDurationMs: frames * hopMs,
        meterVersion: "test",
        measuredAt: new Date(0).toISOString(),
      });
    };
    const alpha = tracks.find((track) => track.title === "Alpha")!;
    const bravo = tracks.find((track) => track.title === "Bravo")!;
    for (const track of [alpha, bravo]) {
      catalog.analyses.upsert({
        trackId: track.id,
        analyzerName: DSP_ANALYZER_NAME,
        analyzerVersion: DSP_ANALYZER_VERSION,
        bpm: 174,
        bpmConfidence: 0.9,
        bpmRaw: 174,
        beatTimesMs: Array.from({ length: 64 }, (_, i) => i * 345),
        downbeatTimesMs: [0, 1380],
        gridRejected: false,
        gridRejectionReason: null,
        musicalKey: "Fm",
        keyConfidence: 0.7,
        keyMode: "minor",
        camelotKey: "4A",
        tempoStability: 0.8,
        downbeatConfidence: 0.8,
        integratedLufs: -13,
        truePeakDb: -3,
        lowBandEnergy: null,
        midBandEnergy: null,
        highBandEnergy: null,
        waveformSummary: null,
        beatAnchorMs: null,
        descriptors: null,
        engineRuntimeMs: 1,
        analyzedAt: new Date().toISOString(),
        suggestedCues: [],
        sections: [],
      });
    }
    storeSeries(alpha.id, -10);
    storeSeries(bravo.id, -16);
    // Build the plan through buildEntries WITH the series lookup so the
    // stamped contract freezes its predicted profile (gains stay the
    // level-match values: 0/0 against equal integrated summaries).
    const analysisToTrack = (trackId: string) => {
      const track = catalog.repository.findById(trackId)!;
      const row = catalog.analyses.findByTrackId(trackId);
      return {
        ...track,
        analysis: row ? analysisToTimeline(row) : null,
      };
    };
    const entries = buildEntries(
      [analysisToTrack(alpha.id), analysisToTrack(bravo.id)],
      1000,
      new Map([
        [
          alpha.id,
          {
            sourceStartMs: 0,
            sourceEndMs: 8000,
            transitionToNext: seedPlan.entries[0]!.transitionToNext,
          },
        ],
        [bravo.id, { sourceStartMs: 0, sourceEndMs: 8000 }],
      ]),
      { loudnessSeries: (trackId) => catalog.analyses.getLoudness(trackId) },
    );
    const plan: SetPlanV1 = {
      ...seedPlan,
      entries,
    };
    catalog.setPlans.save(plan, 1, {
      seed: 1,
      selected: [],
      rejected: [],
      harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
    });
    const contract = (entries[0]!.transitionToNext!.parameters as Record<string, unknown>)
      .resolvedJoin as { loudness?: { predictedEndpointStepLu: number | null } | null };
    expect(contract?.loudness?.predictedEndpointStepLu).toBeCloseTo(-6, 1);
    const started = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(started.job.id, 15_000);
    expect(done.status).toBe("succeeded");
    const manifest = catalog.service.getRenderManifest(done.id);
    // The manifest row froze the prediction.
    expect(manifest.tracks[0]?.predictedLoudness?.predictedEndpointStepLu).toBeCloseTo(-6, 1);
    const checked = await catalog.service.checkRender(done.id);
    const join = checked.joins[0]!;
    // Predicted vs measured, reconciled explicitly: the fake master
    // measures a flat curve (step 0), so the delta is the full
    // prediction — exactly the source-arithmetic-vs-blend disagreement
    // the field exists to expose.
    expect(join.predictedEndpointStepLu).toBeCloseTo(-6, 1);
    expect(join.predictedMinusMeasuredLu).toBeCloseTo(-6 - (join.levelStepLu ?? 0), 1);
    // The plan-side prediction blocks verification only through the
    // MEASURED gate (L00/L05): the frozen profile is evidence, not a
    // verdict on the render.
    expect(join.levelStepStatus).toBe("pass");
    expect(checked.ok).toBe(true);
  });

  it("reuses the persisted verdict for unchanged bytes and re-measures on mutation (L05)", async () => {
    const state = { script: null as IncidentScript, curveRuns: 0 };
    const {
      checked: first,
      catalog,
      masterPath,
    } = await renderIncident(
      { outgoingGainDb: 0, incomingGainDb: 0 },
      { before: -14.3, after: -15.0 },
      state,
    );
    expect(first.verification.source).toBe("measured");
    expect(state.curveRuns).toBe(1);
    const jobId = first.renderJobId;
    // Second check of the SAME bytes: the persisted verdict is reused —
    // no new meter pass.
    const second = await catalog.service.checkRender(jobId);
    expect(second.verification.source).toBe("cache");
    expect(second.verification.checkedAt).toBe(first.verification.checkedAt);
    expect(state.curveRuns).toBe(1);
    expect(second.joins[0]!.levelStepLu).toBe(first.joins[0]!.levelStepLu);
    // Mutating the output invalidates the verdict: fresh measurement,
    // honest warning that the bytes no longer match the manifest.
    const bytes = await readFile(masterPath);
    await writeFile(masterPath, Buffer.concat([bytes, Buffer.from([0])]));
    const third = await catalog.service.checkRender(jobId);
    expect(third.verification.source).toBe("measured");
    expect(state.curveRuns).toBe(2);
    expect(third.warnings.join("\n")).toMatch(/differ from the render manifest checksum/);
  });
});

function stubAnalysis(
  catalog: ReturnType<typeof createCatalogRuntime>,
  trackId: string,
  extras: { bpm: number; beatTimesMs: number[] },
): void {
  catalog.analyses.upsert({
    trackId,
    analyzerName: DSP_ANALYZER_NAME,
    analyzerVersion: DSP_ANALYZER_VERSION,
    bpm: extras.bpm,
    bpmConfidence: 0.9,
    bpmRaw: extras.bpm,
    referenceBpm: null,
    beatTimesMs: extras.beatTimesMs,
    downbeatTimesMs: extras.beatTimesMs.slice(0, 1),
    gridRejected: false,
    gridRejectionReason: null,
    gridSource: "analyzed",
    musicalKey: "Fm",
    keyConfidence: 0.7,
    keyMode: "minor",
    camelotKey: "4A",
    keyCandidates: null,
    tempoStability: 0.8,
    downbeatConfidence: 0.8,
    integratedLufs: null,
    truePeakDb: null,
    lowBandEnergy: null,
    midBandEnergy: null,
    highBandEnergy: null,
    waveformSummary: null,
    beatAnchorMs: null,
    descriptors: null,
    engineRuntimeMs: 1,
    analyzedAt: new Date().toISOString(),
    suggestedCues: [],
    sections: [],
  });
}
