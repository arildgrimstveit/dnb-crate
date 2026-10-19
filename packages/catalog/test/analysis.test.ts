import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildClickTrackPcm, encodeMonoWav } from "@dnb-crate/audio-analysis";
import {
  DSP_ANALYZER_NAME,
  DSP_ANALYZER_VERSION,
  type AppConfig,
  type SetPlanV1,
} from "@dnb-crate/domain";

import { createCatalogRuntime, writeSineWav } from "../src/index.ts";
import { createFakeFfmpegRunner } from "@dnb-crate/audio-renderer";
import { LoudnessBackfiller } from "../src/analysis/loudness.ts";
import { silentLogger } from "@dnb-crate/domain";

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

describe("track analysis and aligned transitions", () => {
  it("analyzes a 174 BPM click track and keeps manual BPM over the analyzer", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-an-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    const pcm = buildClickTrackPcm({ bpm: 174, durationMs: 12_000 });
    await writeFile(path.join(library, "click.wav"), encodeMonoWav(pcm));
    await catalog.service.scanLibrary();
    const track = catalog.service.searchTracks({ query: "click", limit: 1 }).tracks[0]!;
    catalog.service.updateTrackMetadata(track.id, { bpm: 170, energy: 8 });
    const started = catalog.service.startTrackAnalysis({ trackIds: [track.id] });
    const done = await catalog.service.waitForAnalysisJob(started.job.id, 60_000);
    expect(done.status).toBe("succeeded");
    const analysis = catalog.service.getTrackAnalysis(track.id);
    expect(analysis.canonicalBpm).toBe(170);
    expect(analysis.canonicalBpmSource).toBe("manual");
    expect(analysis.gridRejected).toBe(false);
    expect(analysis.gridSource).toBe("analyzed");
    expect(Math.abs((analysis.bpm ?? 0) - 174)).toBeLessThan(1);
    expect(analysis.suggestedCues.length).toBeGreaterThan(0);
    expect(analysis.analyzerVersion).toBe("3.13.0");
    expect(analysis.descriptors?.energy).toBeTypeOf("number");
    expect(analysis.descriptors?.danceability).toBeTypeOf("number");
  });

  it("re-analyzes under the new inputs when the beat anchor moves during the loudness window (Q02)", async () => {
    // Roadmap reproduced race: stage publication rereads the beat anchor and
    // fingerprint AFTER the awaited analysis, so an anchor edit landing in
    // the loudness subprocess window stamps the OLD-anchor DSP result
    // current under the NEW anchor identity - the stale grid looks fresh
    // forever. The fix captures the inputs the evidence was actually
    // computed under, discards superseded results, and re-runs once under
    // the current inputs.
    const root = path.join(
      os.tmpdir(),
      `dnb-q02-anchor-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const { createFakeFfmpegRunner } = await import("@dnb-crate/audio-renderer");
    const base = createFakeFfmpegRunner();
    let releaseLoudness: (() => void) | null = null;
    const loudnessGate = new Promise<void>((resolve) => {
      releaseLoudness = resolve;
    });
    let sawLoudness = false;
    const catalog = createCatalogRuntime(testConfig(root), undefined, {
      processRunner: {
        run: async (request) => {
          if (request.args.some((arg) => String(arg).includes("ebur128"))) {
            sawLoudness = true;
            await loudnessGate;
          }
          return base.run(request);
        },
      },
    });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    const pcm = buildClickTrackPcm({ bpm: 174, durationMs: 12_000 });
    await writeFile(path.join(library, "click.wav"), encodeMonoWav(pcm));
    await catalog.service.scanLibrary();
    const track = catalog.service.searchTracks({ query: "click", limit: 1 }).tracks[0]!;

    const started = catalog.service.startTrackAnalysis({ trackIds: [track.id] });
    // Wait for the loudness subprocess window to open.
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (sawLoudness) {
          clearInterval(timer);
          resolve();
        }
      }, 10);
    });
    // Edit the anchor mid-computation (null -> 100 ms), exactly the
    // roadmap reproduction.
    catalog.service.setCuePoints(track.id, [], 100);
    (releaseLoudness as unknown as () => void)();
    const done = await catalog.service.waitForAnalysisJob(started.job.id, 60_000);
    expect(done.status).toBe("succeeded");

    // The published evidence was recomputed under the NEW anchor - never an
    // old-anchor grid stamped current under anchor=100.
    const analysis = catalog.service.getTrackAnalysis(track.id);
    expect(analysis.beatAnchorMs).toBe(100);
    // And it is GENUINELY current: recomputed, not merely relabeled.
    expect(catalog.analyses.listIdsForScope("stale")).not.toContain(track.id);
  });

  it("a mid-byte edit that preserves the weak fingerprint invalidates DSP (Q02 strong identity)", async () => {
    // Roadmap reproduced gap: the fast fingerprint hashes size plus the
    // first/last 64 KiB, so a middle-byte edit keeps the identity and the
    // stale analysis stays "current". DSP stages now carry a strong
    // content identity (full-file SHA-256 + stat observed at analysis
    // time); freshness re-verifies it - stat-assisted, re-hashing on stat
    // drift - so the edit is caught and the track re-analyzed.
    const root = path.join(
      os.tmpdir(),
      `dnb-q02-content-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    const pcm = buildClickTrackPcm({ bpm: 174, durationMs: 12_000 });
    const clickPath = path.join(library, "click.wav");
    await writeFile(clickPath, encodeMonoWav(pcm));
    await catalog.service.scanLibrary();
    const track = catalog.service.searchTracks({ query: "click", limit: 1 }).tracks[0]!;
    const first = catalog.service.startTrackAnalysis({ trackIds: [track.id] });
    await catalog.service.waitForAnalysisJob(first.job.id, 60_000);
    const stageAfterFirst = catalog.analyses.getStage(track.id, "dsp");
    expect(stageAfterFirst?.contentHash).toBeTruthy();
    const analyzedAtFirst = catalog.service.getTrackAnalysis(track.id).analyzedAt;

    // Flip one MIDDLE byte: size and both 64 KiB edges are unchanged, so
    // the weak fingerprint cannot see it.
    const bytes = Buffer.from(await readFile(clickPath));
    bytes[Math.floor(bytes.length / 2)] = (bytes[Math.floor(bytes.length / 2)] ?? 0) ^ 0xff;
    await writeFile(clickPath, bytes);
    // Give the filesystem a moment so mtime differs from the recorded stat.
    await new Promise((resolve) => setTimeout(resolve, 25));

    const second = catalog.service.startTrackAnalysis({ trackIds: [track.id] });
    await catalog.service.waitForAnalysisJob(second.job.id, 60_000);
    // The track was RE-ANALYZED (not skipped): new analyzedAt, and the
    // stage's strong identity now describes the edited bytes.
    const analysis = catalog.service.getTrackAnalysis(track.id);
    const stageAfterSecond = catalog.analyses.getStage(track.id, "dsp");
    expect(analysis.analyzedAt).not.toBe(analyzedAtFirst);
    expect(stageAfterSecond?.contentHash).not.toBe(stageAfterFirst?.contentHash);
  });

  it("analysis stores the time-indexed loudness series with content identity (Q04)", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-q04-loudness-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    const pcm = buildClickTrackPcm({ bpm: 174, durationMs: 12_000 });
    await writeFile(path.join(library, "click.wav"), encodeMonoWav(pcm));
    await catalog.service.scanLibrary();
    const track = catalog.service.searchTracks({ query: "click", limit: 1 }).tracks[0]!;
    const started = catalog.service.startTrackAnalysis({ trackIds: [track.id] });
    const done = await catalog.service.waitForAnalysisJob(started.job.id, 60_000);
    expect(done.status).toBe("succeeded");

    const loudness = catalog.analyses.getLoudness(track.id);
    expect(loudness).not.toBeNull();
    // The fake runner's ebur128 text carries four frames (one silent).
    expect(loudness!.frameCount).toBe(4);
    expect(loudness!.hopMs).toBe(100);
    expect(loudness!.units).toBe("LUFS");
    expect(loudness!.sourceIdentity).toContain("ebur128");
    // Silence stays null; coverage reflects it.
    expect(loudness!.shortTermLufs[2]).toBeNull();
    expect(loudness!.coverage).toBeCloseTo(0.75, 5);
    // The summary matches the analysis row the descriptors consumed.
    expect(loudness!.integratedLufs).toBe(
      catalog.service.getTrackAnalysis(track.id).integratedLufs,
    );
    // Q02 identity discipline: the row records the strong content hash of
    // the bytes it measured.
    expect(loudness!.contentHash).toMatch(/^[0-9a-f]{64}$/);

    // Q04 wiring: the timeline analysis carries the section-aware body
    // loudness from the stored series (median over valid frames).
    const timeline = catalog.service.toTimeline(
      catalog.repository.listAll().find((t) => t.id === track.id)!,
    );
    expect(timeline?.bodyShortTermLufs).not.toBeNull();
    expect(timeline!.bodyShortTermLufs!).toBe(loudness!.medianShortTermLufs);
  });

  it("the stale scope catches mid-byte edits through stat drift (Q02)", async () => {
    // The weak fingerprint cannot see a middle-byte edit, so the SQL-side
    // stale scope alone would miss it (with a single-track library it
    // finds nothing at all). The stat-drift union adds candidates whose
    // recorded strong identity no longer matches the file stat; the job's
    // strong freshness gate then re-analyzes them.
    const root = path.join(
      os.tmpdir(),
      `dnb-q02-scope-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    // keyAnalysis off isolates the selection question: without the strong
    // stat-drift union, the weak stale scope finds NOTHING for a mid-byte
    // edit (the key-backfill branch would otherwise mask the gap by
    // pulling the track into the job, where the already-committed strong
    // freshness gate re-analyzes it).
    const catalog = createCatalogRuntime(
      { ...testConfig(root), analysis: { defaultEngine: "dnb-crate-dsp", keyAnalysis: "off" } },
      undefined,
      { useFakeFfmpeg: true },
    );
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    const pcm = buildClickTrackPcm({ bpm: 174, durationMs: 12_000 });
    const clickPath = path.join(library, "click.wav");
    await writeFile(clickPath, encodeMonoWav(pcm));
    await catalog.service.scanLibrary();
    const track = catalog.service.searchTracks({ query: "click", limit: 1 }).tracks[0]!;
    const first = catalog.service.startTrackAnalysis({ trackIds: [track.id] });
    await catalog.service.waitForAnalysisJob(first.job.id, 60_000);
    const analyzedAtFirst = catalog.service.getTrackAnalysis(track.id).analyzedAt;

    const bytes = Buffer.from(await readFile(clickPath));
    bytes[Math.floor(bytes.length / 2)] = (bytes[Math.floor(bytes.length / 2)] ?? 0) ^ 0xff;
    await writeFile(clickPath, bytes);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const second = catalog.service.startTrackAnalysis({ scope: "stale" });
    await catalog.service.waitForAnalysisJob(second.job.id, 60_000);
    // The stat-drifted track was selected AND re-analyzed, not skipped.
    expect(second.job.trackIds).toContain(track.id);
    expect(catalog.service.getTrackAnalysis(track.id).analyzedAt).not.toBe(analyzedAtFirst);
  });

  it("ranks bass_swap when energy rises and blocks aligned render on a rejected grid", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-tr-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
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
    catalog.service.updateTrackMetadata(alpha.id, { energy: 4, bpm: 174 });
    catalog.service.updateTrackMetadata(bravo.id, { energy: 9, bpm: 174 });
    const started = catalog.service.startTrackAnalysis({
      trackIds: [alpha.id, bravo.id],
    });
    await catalog.service.waitForAnalysisJob(started.job.id, 60_000);
    const planned = catalog.service.planTransition({
      outgoingTrackId: alpha.id,
      incomingTrackId: bravo.id,
      preferredType: "any",
      barCount: 16,
    });
    expect(planned.proposals[0]?.type).toBe("bass_swap");
    const validated = catalog.service.validateTransition({
      outgoingTrackId: alpha.id,
      incomingTrackId: bravo.id,
      type: "phrase_mix",
      barCount: 16,
    });
    expect(validated.valid).toBe(false);

    const transitionId = crypto.randomUUID();
    const plan: SetPlanV1 = {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      name: "Aligned block",
      targetDurationMs: 15_000,
      targetBpm: 174,
      requestedArc: [
        { atFraction: 0, targetEnergy: 3 },
        { atFraction: 1, targetEnergy: 9 },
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
            type: "phrase_mix",
            durationMs: 2000,
            outgoingCuePointId: null,
            incomingCuePointId: null,
            parameters: {},
          },
        },
        {
          id: crypto.randomUUID(),
          trackId: bravo.id,
          order: 1,
          sourceStartMs: 0,
          sourceEndMs: 8000,
          timelineStartMs: 6000,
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
    await expect(catalog.service.startSetRender({ setPlanId: plan.id })).rejects.toMatchObject({
      code: "INVALID_SET_PLAN",
    });
    const crossfade = catalog.service.updateSetPlan({
      setPlanId: plan.id,
      setTransition: { entryId: plan.entries[0]!.id, type: "crossfade", durationMs: 1000 },
    });
    expect(crossfade.plan.entries[0]?.transitionToNext?.type).toBe("crossfade");
    const startedRender = await catalog.service.startSetRender({ setPlanId: plan.id });
    const done = await catalog.service.waitForRenderJob(startedRender.job.id, 15_000);
    expect(done.status).toBe("succeeded");
  });

  it("splits in-range and out-of-range published BPM in the analysis report", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-rep-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    const click = buildClickTrackPcm({ bpm: 174, durationMs: 12_000 });
    await writeFile(path.join(library, "inrange.wav"), encodeMonoWav(click));
    await writeSineWav(path.join(library, "outrange.wav"), {
      title: "Out",
      artist: "X",
      durationMs: 4000,
    });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 10 }).tracks;
    const inRange = tracks.find((item) => item.title === "inrange")!;
    const outRange = tracks.find((item) => item.title === "Out")!;
    catalog.service.updateTrackMetadata(inRange.id, { bpm: 174, bpmSource: "published" });
    catalog.service.updateTrackMetadata(outRange.id, { bpm: 125, bpmSource: "published" });
    const started = catalog.service.startTrackAnalysis({
      trackIds: [inRange.id, outRange.id],
    });
    await catalog.service.waitForAnalysisJob(started.job.id, 60_000);
    const report = catalog.service.getAnalysisReport();
    expect(report.inRange.count).toBeGreaterThanOrEqual(1);
    expect(report.outOfRange.count).toBeGreaterThanOrEqual(1);
    expect(report.needsReview.some((row) => row.reason === "out-of-range")).toBe(true);
    expect(report.engines.some((row) => row.trackId === inRange.id)).toBe(true);
    expect(report.dspWithinHalfBpm).toBe(report.inRange.withinHalf);
  });

  it("selects unanalyzed and stale scopes", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-scope-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    await writeSineWav(path.join(library, "fresh.wav"), { title: "Fresh", durationMs: 2000 });
    await writeSineWav(path.join(library, "oldver.wav"), { title: "OldVer", durationMs: 2000 });
    await writeSineWav(path.join(library, "noref.wav"), { title: "NoRef", durationMs: 2000 });
    await writeSineWav(path.join(library, "plain.wav"), { title: "Plain", durationMs: 2000 });
    await writeSineWav(path.join(library, "v210.wav"), { title: "V210", durationMs: 2000 });
    await writeSineWav(path.join(library, "nokey.wav"), { title: "NoKey", durationMs: 2000 });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 10 }).tracks;
    const fresh = tracks.find((item) => item.title === "Fresh")!;
    const oldVer = tracks.find((item) => item.title === "OldVer")!;
    const noRef = tracks.find((item) => item.title === "NoRef")!;
    const plain = tracks.find((item) => item.title === "Plain")!;
    const v210 = tracks.find((item) => item.title === "V210")!;
    const noKey = tracks.find((item) => item.title === "NoKey")!;
    catalog.service.updateTrackMetadata(fresh.id, { bpm: 174, bpmSource: "published" });
    catalog.service.updateTrackMetadata(noRef.id, { bpm: 174, bpmSource: "published" });
    catalog.service.updateTrackMetadata(v210.id, { bpm: 174, bpmSource: "published" });
    catalog.service.updateTrackMetadata(noKey.id, { bpm: 174, bpmSource: "published" });
    const stub = (trackId: string, version: string, referenceBpm: number | null) => {
      catalog.analyses.upsert({
        trackId,
        analyzerName: DSP_ANALYZER_NAME,
        analyzerVersion: version,
        bpm: 174,
        bpmConfidence: 0.8,
        bpmRaw: 174,
        referenceBpm,
        beatTimesMs: [],
        downbeatTimesMs: [],
        gridRejected: false,
        gridRejectionReason: null,
        gridSource: "analyzed",
        musicalKey: null,
        keyConfidence: null,
        keyMode: null,
        camelotKey: null,
        tempoStability: null,
        downbeatConfidence: null,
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
      catalog.repository.setAnalysisStatus(trackId, "complete");
    };
    stub(fresh.id, DSP_ANALYZER_VERSION, 174);
    stub(oldVer.id, "2.0.0", null);
    stub(noRef.id, DSP_ANALYZER_VERSION, null);
    stub(v210.id, "2.1.0", 174);
    stub(noKey.id, DSP_ANALYZER_VERSION, 174);

    const unanalyzed = catalog.analyses.listIdsForScope("unanalyzed");
    expect(unanalyzed).toEqual([plain.id]);
    const stale = new Set(catalog.analyses.listIdsForScope("stale"));
    expect(stale.has(plain.id)).toBe(true);
    expect(stale.has(oldVer.id)).toBe(true);
    expect(stale.has(noRef.id)).toBe(true);
    expect(stale.has(v210.id)).toBe(true);
    expect(stale.has(fresh.id)).toBe(false);
    expect(stale.has(noKey.id)).toBe(false);
    const all = catalog.analyses.listIdsForScope("all");
    expect(all).toHaveLength(6);

    catalog.analyses.setStage(fresh.id, "key", {
      state: "succeeded",
      fingerprint: catalog.repository.findById(fresh.id)!.fileFingerprint,
      identity: "keyfinder-test",
      reason: null,
    });
    const started = catalog.service.startTrackAnalysis({ scope: "unanalyzed" });
    expect(started.job.trackIds).toEqual([plain.id]);
    const staleJob = catalog.service.startTrackAnalysis({ scope: "stale" });
    expect(new Set(staleJob.job.trackIds)).toEqual(
      new Set([plain.id, oldVer.id, noRef.id, v210.id, noKey.id]),
    );
    expect(staleJob.job.trackIds).not.toContain(fresh.id);
  });

  it("stores bpmHint on a rejected in-range analysis and keeps published 176 over free 175", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-hint-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    const click175 = buildClickTrackPcm({ bpm: 175, durationMs: 12_000 });
    const click174 = buildClickTrackPcm({ bpm: 174, durationMs: 12_000 });
    await writeFile(path.join(library, "memory.wav"), encodeMonoWav(click175));
    await writeFile(path.join(library, "mismatch.wav"), encodeMonoWav(click174));
    await writeFile(path.join(library, "halftime.wav"), encodeMonoWav(click174));
    await writeSineWav(path.join(library, "hintonly.wav"), { title: "HintOnly", durationMs: 2000 });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 10 }).tracks;
    const memory = tracks.find((item) => item.title === "memory")!;
    const mismatch = tracks.find((item) => item.title === "mismatch")!;
    const halftime = tracks.find((item) => item.title === "halftime")!;
    const hintOnly = tracks.find((item) => item.title === "HintOnly")!;
    catalog.service.updateTrackMetadata(memory.id, { bpm: 176, bpmSource: "published" });
    catalog.service.updateTrackMetadata(mismatch.id, { bpm: 150, bpmSource: "published" });
    catalog.service.updateTrackMetadata(halftime.id, { bpm: 87, bpmSource: "published" });
    const started = catalog.service.startTrackAnalysis({
      trackIds: [memory.id, mismatch.id, halftime.id],
    });
    await catalog.service.waitForAnalysisJob(started.job.id, 60_000);
    const accepted = catalog.service.getTrackAnalysis(memory.id);
    expect(accepted.gridRejected).toBe(false);
    expect(accepted.gridSource).toBe("analyzed");
    expect(accepted.canonicalBpm).toBe(176);
    expect(accepted.referenceBpm).toBe(176);
    expect(accepted.bpmHint).toBeNull();

    const kept = catalog.service.getTrackAnalysis(mismatch.id);
    expect(kept.gridRejected).toBe(false);
    expect(kept.gridSource).toBe("analyzed");
    expect(Math.abs((kept.bpm ?? 0) - 174)).toBeLessThan(1);
    expect(kept.canonicalBpm).toBe(150);
    expect(kept.bpmHint).toBeNull();

    const folded = catalog.service.getTrackAnalysis(halftime.id);
    expect(folded.gridRejected).toBe(false);
    expect(Math.abs((folded.bpm ?? 0) - 174)).toBeLessThan(1);
    expect(folded.canonicalBpm).toBe(87);

    catalog.analyses.upsert({
      trackId: hintOnly.id,
      analyzerName: DSP_ANALYZER_NAME,
      analyzerVersion: DSP_ANALYZER_VERSION,
      bpm: null,
      bpmConfidence: 0.45,
      bpmRaw: 174,
      referenceBpm: null,
      beatTimesMs: [],
      downbeatTimesMs: [],
      gridRejected: true,
      gridRejectionReason: "low confidence",
      gridSource: "analyzed",
      musicalKey: null,
      keyConfidence: null,
      keyMode: null,
      camelotKey: null,
      tempoStability: null,
      downbeatConfidence: null,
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
    const readiness = catalog.service.getPlanningReadiness(hintOnly.id).tracks[0]!;
    expect(readiness.missing).not.toContain("bpm");
    expect(readiness.bpmSource).toBe("hint");
  });

  it("pipelines prefetch without changing stored rows", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-pipe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const click = buildClickTrackPcm({ bpm: 174, durationMs: 12_000 });
    await writeFile(path.join(library, "one.wav"), encodeMonoWav(click));
    await writeFile(path.join(library, "two.wav"), encodeMonoWav(click));
    const sequential = createCatalogRuntime(
      { ...testConfig(root), analysis: { defaultEngine: "dnb-crate-dsp", prefetch: 0 } },
      undefined,
      { useFakeFfmpeg: true },
    );
    cleanups.push(() => sequential.close());
    await sequential.service.scanLibrary();
    const seqTracks = sequential.service.searchTracks({ limit: 10 }).tracks;
    const seqStarted = sequential.service.startTrackAnalysis({
      trackIds: seqTracks.map((item) => item.id),
    });
    await sequential.service.waitForAnalysisJob(seqStarted.job.id, 60_000);
    const seqRows = seqTracks.map((item) => sequential.service.getTrackAnalysis(item.id));

    const pipedRoot = path.join(
      os.tmpdir(),
      `dnb-pipe2-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const pipedLibrary = path.join(pipedRoot, "library");
    await mkdir(pipedLibrary, { recursive: true });
    await writeFile(path.join(pipedLibrary, "one.wav"), encodeMonoWav(click));
    await writeFile(path.join(pipedLibrary, "two.wav"), encodeMonoWav(click));
    const piped = createCatalogRuntime(
      { ...testConfig(pipedRoot), analysis: { defaultEngine: "dnb-crate-dsp", prefetch: 1 } },
      undefined,
      { useFakeFfmpeg: true },
    );
    cleanups.push(() => piped.close());
    await piped.service.scanLibrary();
    const pipedTracks = piped.service.searchTracks({ limit: 10 }).tracks;
    const pipedStarted = piped.service.startTrackAnalysis({
      trackIds: pipedTracks.map((item) => item.id),
    });
    await piped.service.waitForAnalysisJob(pipedStarted.job.id, 60_000);
    const pipedRows = pipedTracks.map((item) => piped.service.getTrackAnalysis(item.id));
    expect(pipedRows.map((row) => row.bpm)).toEqual(seqRows.map((row) => row.bpm));
    expect(pipedRows.map((row) => row.gridRejected)).toEqual(
      seqRows.map((row) => row.gridRejected),
    );
    expect(pipedRows.map((row) => row.gridSource)).toEqual(seqRows.map((row) => row.gridSource));
  });

  it("rebuilds an anchor grid at the canonical BPM, not the stored analysis BPM", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-anchor-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    await writeSineWav(path.join(library, "memory.wav"), {
      title: "Memory",
      artist: "Test",
      durationMs: 12_000,
    });
    await catalog.service.scanLibrary();
    const track = catalog.service.searchTracks({ query: "Memory", limit: 1 }).tracks[0]!;
    catalog.service.updateTrackMetadata(track.id, { bpm: 176, bpmSource: "published" });
    catalog.analyses.upsert({
      trackId: track.id,
      analyzerName: DSP_ANALYZER_NAME,
      analyzerVersion: DSP_ANALYZER_VERSION,
      bpm: 175,
      bpmConfidence: 0.4,
      bpmRaw: 175,
      referenceBpm: 176,
      beatTimesMs: [0, 343],
      downbeatTimesMs: [0],
      gridRejected: true,
      gridRejectionReason: "low confidence",
      gridSource: "analyzed",
      musicalKey: null,
      keyConfidence: 0.01,
      keyMode: null,
      camelotKey: null,
      tempoStability: 0.4,
      downbeatConfidence: 0.4,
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
    catalog.service.setCuePoints(track.id, [], 0);
    const analysis = catalog.service.getTrackAnalysis(track.id);
    expect(analysis.bpm).toBe(176);
    expect(analysis.gridSource).toBe("anchor");
    expect(analysis.gridRejected).toBe(false);
    expect(analysis.bpmConfidence ?? 0).toBeGreaterThanOrEqual(0.6);
    const period = analysis.beatTimesMs[1]! - analysis.beatTimesMs[0]!;
    expect(period).toBeCloseTo(60_000 / 176, 0);
  });

  it("reads a leftover sidecar rhythm row when evidence is selected", async () => {
    const root = path.join(
      os.tmpdir(),
      `dnb-sel-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(testConfig(root), undefined, { useFakeFfmpeg: true });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    await writeSineWav(path.join(library, "sidecar.wav"), {
      title: "Sidecar",
      artist: "Test",
      durationMs: 12_000,
    });
    await catalog.service.scanLibrary();
    const track = catalog.service.searchTracks({ query: "Sidecar", limit: 1 }).tracks[0]!;
    const base = {
      trackId: track.id,
      analyzerVersion: DSP_ANALYZER_VERSION,
      bpmConfidence: 0.9,
      bpmRaw: 174,
      referenceBpm: null,
      beatTimesMs: [0, 345],
      downbeatTimesMs: [0],
      gridRejected: false,
      gridRejectionReason: null,
      musicalKey: null,
      keyConfidence: null,
      keyMode: null,
      camelotKey: null,
      tempoStability: 0.9,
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
    };
    catalog.analyses.upsert({
      ...base,
      analyzerName: DSP_ANALYZER_NAME,
      bpm: 174,
      gridSource: "analyzed",
    });
    catalog.analyses.upsert({
      ...base,
      analyzerName: "beat-this",
      bpm: 176,
      bpmRaw: 176,
      gridSource: "sidecar",
    });
    expect(catalog.service.getTrackAnalysis(track.id).bpm).toBe(174);
    catalog.service.selectTrackEvidence({
      trackId: track.id,
      rhythmEngine: "beat-this",
      reason: "test",
    });
    expect(catalog.service.getTrackAnalysis(track.id).bpm).toBe(176);
    expect(catalog.service.getTrackAnalysis(track.id).analyzerName).toBe("beat-this");
  });
});

describe("analysis freshness: inputs, force, and anchor invalidation (F9)", () => {
  async function clickCatalog(config?: AppConfig["analysis"]) {
    const root = path.join(
      os.tmpdir(),
      `dnb-f9-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const catalog = createCatalogRuntime(
      {
        ...testConfig(root),
        analysis: config ?? { defaultEngine: "dnb-crate-dsp" },
      },
      undefined,
      { useFakeFfmpeg: true },
    );
    const pcm = buildClickTrackPcm({ bpm: 174, durationMs: 12_000 });
    await writeFile(path.join(library, "click.wav"), encodeMonoWav(pcm));
    await catalog.service.scanLibrary();
    const track = catalog.service.searchTracks({ query: "click", limit: 1 }).tracks[0]!;
    const started = catalog.service.startTrackAnalysis({ trackIds: [track.id] });
    const done = await catalog.service.waitForAnalysisJob(started.job.id, 60_000);
    expect(done.status).toBe("succeeded");
    return { root, catalog, trackId: track.id };
  }

  it("re-analyzes when the configured tempo bounds change, and not when they do not", async () => {
    const { root, catalog, trackId } = await clickCatalog();
    const before = catalog.service.getTrackAnalysis(trackId).analyzedAt;
    // Unchanged config: a stale pass finds nothing to do.
    expect(catalog.analyses.listIdsForScope("stale")).not.toContain(trackId);
    await catalog.close();
    cleanups.pop();

    // Reopening the same catalog with tempo bounds configured changes the
    // effective input identity: the current row must become stale and a
    // stale pass must actually re-run the DSP.
    const reopened = createCatalogRuntime(
      {
        ...testConfig(root),
        analysis: { defaultEngine: "dnb-crate-dsp", bpmMin: 160, bpmMax: 190 },
      },
      undefined,
      { useFakeFfmpeg: true },
    );
    cleanups.push(() => reopened.close());
    expect(reopened.analyses.listIdsForScope("stale", { bpmMin: 160, bpmMax: 190 })).toContain(
      trackId,
    );
    const rerun = reopened.service.startTrackAnalysis({ scope: "stale" });
    const done = await reopened.service.waitForAnalysisJob(rerun.job.id, 60_000);
    expect(done.status).toBe("succeeded");
    const after = reopened.service.getTrackAnalysis(trackId).analyzedAt;
    expect(Date.parse(after)).toBeGreaterThanOrEqual(Date.parse(before));
    expect(after).not.toBe(before);
    // Idempotent: with bounds unchanged now, stale finds nothing again.
    expect(reopened.analyses.listIdsForScope("stale", { bpmMin: 160, bpmMax: 190 })).not.toContain(
      trackId,
    );
  });

  it("forces a DSP pass for explicitly requested tracks even when current", async () => {
    const { catalog, trackId } = await clickCatalog();
    const before = catalog.service.getTrackAnalysis(trackId).analyzedAt;
    expect(catalog.analyses.listIdsForScope("stale")).not.toContain(trackId);
    const rerun = catalog.service.startTrackAnalysis({ trackIds: [trackId] });
    expect(rerun.job.forceDsp).toBe(true);
    const done = await catalog.service.waitForAnalysisJob(rerun.job.id, 60_000);
    expect(done.status).toBe("succeeded");
    expect(catalog.service.getTrackAnalysis(trackId).analyzedAt).not.toBe(before);
  });

  it("selects a pending row that lost its stage row for stale re-analysis (R10)", async () => {
    const { catalog, trackId } = await clickCatalog();
    // A rescan/legacy row can keep its analysis row while losing the dsp
    // stage record and sitting at pending. The old scope selection returned
    // missing-stage rows as current regardless of status, so the row
    // escaped refresh here while the workflow's scheduler still wanted it.
    catalog.repository.setAnalysisStatus(trackId, "pending");
    catalog.db
      .prepare("DELETE FROM analysis_stages WHERE track_id = ? AND stage = 'dsp'")
      .run(trackId);
    expect(catalog.analyses.listIdsForScope("stale")).toContain(trackId);
    // The legacy policy itself stays intentional: a completed track row
    // with this analyzer version and no stage record remains current.
    catalog.repository.setAnalysisStatus(trackId, "complete");
    expect(catalog.analyses.listIdsForScope("stale")).not.toContain(trackId);
  });

  it("strips grid-indexed features when the beat anchor moves", async () => {
    const { catalog, trackId } = await clickCatalog();
    const analyzed = catalog.service.getTrackAnalysis(trackId);
    expect(analyzed.sections.length).toBeGreaterThan(0);
    expect(analyzed.descriptors?.bars ?? null).not.toBeNull();

    catalog.service.setCuePoints(trackId, [], 3000);

    const anchored = catalog.service.getTrackAnalysis(trackId);
    expect(anchored.gridSource).toBe("anchor");
    expect(anchored.sections).toEqual([]);
    expect(anchored.descriptors?.bars ?? null).toBeNull();
    expect(anchored.descriptors?.grooveSyncopation ?? null).toBeNull();
    expect(anchored.descriptors?.gridPhaseSuspect ?? null).toBeNull();
    // Grid-independent measurements survive until the next full pass.
    expect(anchored.descriptors?.suggestedEnergy).not.toBeNull();
    // The anchor is part of the input identity: the row is stale until
    // re-analysis recomputes the grid-indexed features against it.
    expect(catalog.analyses.listIdsForScope("stale")).toContain(trackId);
  });

  it("re-runs free estimation when the manual reference BPM is removed", async () => {
    const { catalog, trackId } = await clickCatalog();
    catalog.service.updateTrackMetadata(trackId, { bpm: 174 });
    const locked = catalog.service.startTrackAnalysis({ scope: "stale" });
    await catalog.service.waitForAnalysisJob(locked.job.id, 60_000);
    expect(catalog.analyses.listIdsForScope("stale")).not.toContain(trackId);

    catalog.service.updateTrackMetadata(trackId, { bpm: null });
    expect(catalog.analyses.listIdsForScope("stale")).toContain(trackId);
  });
});

describe("L02 loudness evidence backfill (19 October incident)", () => {
  function countingRunner(countRef: { loudnessRuns: number }) {
    // Wraps the fake runner and counts ebur128 series invocations so the
    // tests can prove "backfills once, reuses on repeat".
    const base = createFakeFfmpegRunner();
    const runner: typeof base = {
      run: (request) => {
        if (request.executable.includes("ffprobe")) return base.run(request);
        if (request.args.some((arg) => typeof arg === "string" && arg.includes("ebur128"))) {
          countRef.loudnessRuns += 1;
        }
        return base.run(request);
      },
    };
    return { runner };
  }

  async function analyzedCatalog(countRef: { loudnessRuns: number }) {
    const root = path.join(
      os.tmpdir(),
      `dnb-l02-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const library = path.join(root, "library");
    await mkdir(library, { recursive: true });
    const { runner } = countingRunner(countRef);
    const catalog = createCatalogRuntime(testConfig(root), undefined, { processRunner: runner });
    cleanups.push(async () => {
      await catalog.close();
      await rm(root, { recursive: true, force: true });
    });
    await writeSineWav(path.join(library, "alpha.wav"), {
      title: "Alpha",
      artist: "A",
      durationMs: 8_000,
    });
    await writeSineWav(path.join(library, "bravo.wav"), {
      title: "Bravo",
      artist: "B",
      durationMs: 8_000,
    });
    await catalog.service.scanLibrary();
    const tracks = catalog.service.searchTracks({ limit: 50 }).tracks;
    const started = catalog.service.startTrackAnalysis({ trackIds: tracks.map((t) => t.id) });
    await catalog.service.waitForAnalysisJob(started.job.id, 60_000);
    return { catalog, tracks, library, root };
  }

  it("backfills a DSP-current catalog with zero curves once and reuses on repeat", async () => {
    const count = { loudnessRuns: 0 };
    const { catalog, tracks } = await analyzedCatalog(count);
    // The incident shape: DSP rows current, ZERO loudness rows (the
    // migration created storage but nothing backfilled it).
    catalog.db.prepare("DELETE FROM track_loudness").run();
    expect(tracks.every((track) => catalog.analyses.getLoudness(track.id) == null)).toBe(true);

    const before = count.loudnessRuns;
    const first = await catalog.service.backfillLoudnessEvidence({
      trackIds: tracks.map((t) => t.id),
    });
    expect(first.measured.sort()).toEqual([...tracks.map((t) => t.id)].sort());
    expect(first.failed).toEqual([]);
    expect(count.loudnessRuns - before).toBe(tracks.length);
    // Meter provenance is recorded on the new rows.
    const row = catalog.analyses.getLoudness(tracks[0]!.id);
    expect(row?.sourceDurationMs).toBe(tracks[0]!.durationMs);
    expect(row?.meterVersion).toBeTruthy();
    expect(row?.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(row?.firstFrameMs).toBe(100);

    // Repeat: every row is usable evidence � nothing re-measures.
    const second = await catalog.service.backfillLoudnessEvidence({
      trackIds: tracks.map((t) => t.id),
    });
    expect(second.measured).toEqual([]);
    expect(second.reused.sort()).toEqual([...tracks.map((t) => t.id)].sort());
    expect(count.loudnessRuns - before).toBe(tracks.length);
  });

  it("re-measures when the source content changes (hash invalidation)", async () => {
    const count = { loudnessRuns: 0 };
    const { catalog, tracks, library } = await analyzedCatalog(count);
    const track = tracks[0]!;
    catalog.db.prepare("DELETE FROM track_loudness").run();
    await catalog.service.backfillLoudnessEvidence({ trackIds: [track.id] });
    const storedBefore = catalog.analyses.getLoudness(track.id);

    // Rewrite the source bytes: the stored series describes OLD bytes.
    await writeSineWav(path.join(library, "alpha.wav"), {
      title: "Alpha",
      artist: "A",
      durationMs: 9_000,
      frequencyHz: 220,
    });
    const after = await catalog.service.backfillLoudnessEvidence({ trackIds: [track.id] });
    expect(after.measured).toEqual([track.id]);
    const storedAfter = catalog.analyses.getLoudness(track.id);
    expect(storedAfter?.contentHash).not.toBe(storedBefore?.contentHash);
  });

  it("re-measures when the meter identity changes", async () => {
    const count = { loudnessRuns: 0 };
    const { catalog, tracks } = await analyzedCatalog(count);
    const track = tracks[0]!;
    catalog.db.prepare("DELETE FROM track_loudness").run();
    await catalog.service.backfillLoudnessEvidence({ trackIds: [track.id] });
    const current = catalog.analyses.getLoudness(track.id)!;
    // Simulate a meter change: the row was measured by an older meter.
    catalog.analyses.saveLoudness(track.id, {
      ...current,
      sourceIdentity: "ebur128/peak=true@0.0.0-old",
    });
    const after = await catalog.service.backfillLoudnessEvidence({ trackIds: [track.id] });
    expect(after.measured).toEqual([track.id]);
    expect(catalog.analyses.getLoudness(track.id)?.sourceIdentity).toBe(current.sourceIdentity);
  });

  it("reports failed measurements honestly and never overwrites stored rows", async () => {
    const count = { loudnessRuns: 0 };
    const { catalog, tracks } = await analyzedCatalog(count);
    const missing = tracks[0]!;
    const stale = tracks[1]!;

    // A meter that returns nothing usable (override with nulls).
    const failing = createFakeFfmpegRunner({
      eburForInput: () => ({ integratedLufs: null, truePeakDb: null }),
    });
    const backfiller = new LoudnessBackfiller({
      runner: failing,
      binaries: async () =>
        (await import("@dnb-crate/audio-renderer")).detectFfmpeg(failing, {
          ffmpegPath: "ffmpeg",
          ffprobePath: "ffprobe",
        }),
      analyses: catalog.analyses,
      tracks: catalog.repository,
      logger: silentLogger,
    });

    // Missing row: the failed measurement is reported and NOTHING is
    // stored — an empty failed measurement can never become evidence.
    catalog.db.prepare("DELETE FROM track_loudness WHERE track_id = ?").run(missing.id);
    const report = await backfiller.run([missing.id]);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]!.reason).toMatch(/no frames/);
    expect(catalog.analyses.getLoudness(missing.id)).toBeNull();

    // Stale row: the failed re-measurement leaves the old row untouched.
    await catalog.service.backfillLoudnessEvidence({ trackIds: [stale.id] });
    const staleRow = catalog.analyses.getLoudness(stale.id)!;
    catalog.analyses.saveLoudness(stale.id, {
      ...staleRow,
      sourceIdentity: "ebur128/peak=true@0.0.0-old",
    });
    const staleReport = await backfiller.run([stale.id]);
    expect(staleReport.failed).toHaveLength(1);
    expect(catalog.analyses.getLoudness(stale.id)?.sourceIdentity).toBe(
      "ebur128/peak=true@0.0.0-old",
    );

    // The good meter recovers both on the next run.
    const recovery = await catalog.service.backfillLoudnessEvidence({
      trackIds: [missing.id, stale.id],
    });
    expect(recovery.measured.sort()).toEqual([missing.id, stale.id].sort());
  });
});
