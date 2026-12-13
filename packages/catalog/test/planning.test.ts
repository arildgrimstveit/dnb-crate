import { readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createCatalogRuntime, planFingerprint, writeSineWav } from "../src/index.ts";
import {
  DSP_ANALYZER_NAME,
  VARIETY_AUTO_HISTORY_SCAN,
  VARIETY_HISTORY_MIN_ENTRIES,
  type AppConfig,
  type CreateSetPlanInput,
  type SonicDescriptors,
} from "@dnb-crate/domain";
import { relaxDescriptorFilters } from "../src/planning/pool.ts";
import { compilePlanningConstraints } from "../src/planning/constraints.ts";
import { choosePlan } from "../src/planning/plan-choice.ts";
import { constantSeries } from "../src/planning/loudness-profile.ts";
import { makeSelectionQualityCheck } from "../src/planning/selection.ts";
import { validateSetPlan } from "../src/planning/validate.ts";
import {
  analysisToTimeline,
  buildEntries,
  chooseTransition,
  levelMatchGainDb,
  musicalWindow,
  planDurationMs,
  playableOutputMs,
  type TimelineAnalysis,
  type TimelineTrack,
} from "../src/planning/timeline.ts";
import { planTransition, validateTransition } from "../src/planning/transition-planner.ts";
import type { SetPlanV1, Track, TrackSection } from "@dnb-crate/domain";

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

function runtime() {
  const root = path.join(
    os.tmpdir(),
    `dnb-plan-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const created = createCatalogRuntime(testConfig(root));
  // S12/F10 fixture lifecycle: close AND remove the scratch root — runtime
  // close alone leaks every catalog.sqlite and output dir to the OS temp.
  cleanups.push(async () => {
    await created.close();
    await rm(root, { recursive: true, force: true });
  });
  return created;
}

function createPlan(catalog: ReturnType<typeof runtime>, input: CreateSetPlanInput) {
  return catalog.service.createSetPlan({ ...input, qualityPolicy: input.qualityPolicy ?? "off" });
}

function seedTrack(
  catalog: ReturnType<typeof runtime>,
  spec: {
    id?: string;
    title: string;
    artist: string;
    bpm?: number | null;
    camelot: string;
    energy?: number | null;
    moods?: string[];
    genres?: string[];
    rating?: number;
    durationMs?: number;
    /** Real file path when the fixture writes actual audio (S8 strict
     * freezing needs readable sources). */
    filePath?: string;
  },
): string {
  const id = spec.id ?? crypto.randomUUID();
  const key = spec.camelot.endsWith("A") ? "xmin" : "X";
  catalog.repository.upsertFromScan({
    id,
    filePath: spec.filePath ?? path.join("C:", "virtual", `${spec.title}.wav`),
    fileFingerprint: spec.title,
    artist: spec.artist,
    title: spec.title,
    album: null,
    durationMs: spec.durationMs ?? 150_000,
    sampleRateHz: 44100,
    channels: 2,
    bpm: spec.bpm ?? null,
    bpmSource: spec.bpm == null ? null : "manual",
    musicalKey: key,
    camelotKey: spec.camelot,
    keySource: "manual",
  });
  catalog.service.updateTrackMetadata(id, {
    energy: spec.energy === undefined ? 5 : spec.energy,
    rating: spec.rating ?? 4,
    moods: spec.moods ?? ["liquid"],
    subgenres: spec.genres ? [] : ["liquid"],
    genres: spec.genres,
  });
  return id;
}

function testSonicDescriptors(
  descriptors: Partial<SonicDescriptors> & { energy?: number | null } = {},
): SonicDescriptors {
  return {
    integratedLufs: null,
    shortTermRmsDbfsMean: null,
    shortTermRmsDbfsMax: null,
    truePeakDb: null,
    subBassRatio: descriptors.subBassRatio ?? 0.5,
    brightness: descriptors.brightness ?? 0.1,
    onsetDensity: null,
    dynamicRange: null,
    dropIntensity: null,
    suggestedEnergy:
      descriptors.suggestedEnergy ??
      (descriptors.energy != null ? Math.round(1 + 9 * descriptors.energy) : 6),
    energy: descriptors.energy ?? null,
    danceability: descriptors.danceability ?? null,
    acousticness: descriptors.acousticness ?? null,
    melodicness: descriptors.melodicness ?? null,
    valence: descriptors.valence ?? null,
    waveformSummary: [],
    lowBandEnergy: null,
    midBandEnergy: null,
    highBandEnergy: null,
    chromaVector: null,
    tempoEvidence: null,
    audioStartMs: descriptors.audioStartMs,
    audioEndMs: descriptors.audioEndMs,
    bars: descriptors.bars ?? null,
  };
}

function stubDescriptors(
  catalog: ReturnType<typeof runtime>,
  trackId: string,
  descriptors: Partial<SonicDescriptors> & { energy?: number | null },
  options: {
    gridRejected?: boolean;
    bpm?: number | null;
    bpmRaw?: number | null;
    bpmConfidence?: number | null;
    integratedLufs?: number | null;
  } = {},
): void {
  catalog.analyses.upsert({
    trackId,
    analyzerName: DSP_ANALYZER_NAME,
    analyzerVersion: "3.0.0",
    bpm: options.bpm ?? 174,
    bpmConfidence: options.bpmConfidence ?? 0.8,
    bpmRaw: options.bpmRaw ?? options.bpm ?? 174,
    referenceBpm: null,
    beatTimesMs: [],
    downbeatTimesMs: [],
    gridRejected: options.gridRejected ?? false,
    gridRejectionReason: options.gridRejected ? "low confidence" : null,
    gridSource: "analyzed",
    musicalKey: null,
    keyConfidence: null,
    keyMode: null,
    camelotKey: null,
    tempoStability: null,
    downbeatConfidence: null,
    integratedLufs: options.integratedLufs ?? null,
    truePeakDb: null,
    lowBandEnergy: null,
    midBandEnergy: null,
    highBandEnergy: null,
    waveformSummary: null,
    beatAnchorMs: null,
    descriptors: testSonicDescriptors(descriptors),
    engineRuntimeMs: 1,
    analyzedAt: new Date().toISOString(),
    suggestedCues: [],
    sections: [],
  });
}

describe("set planning", () => {
  it("prefers a clean complete route to a shaky join, but never substitutes a partial route", () => {
    const catalog = runtime();
    for (const artist of ["A", "B", "C"]) {
      const id = seedTrack(catalog, { title: artist, artist, bpm: 174, camelot: "8A" });
      stubDescriptors(catalog, id, { energy: 0.6 });
    }
    const result = catalog.service.createSetPlan({ name: "Routes", targetDurationMs: 390_000 });
    const clean = {
      plan: result.plan,
      explanation: result.explanation,
      partial: result.partial,
      partialReasons: [],
    };
    const shaky = structuredClone(clean);
    shaky.plan.entries[0]!.transitionToNext!.parameters.predictedResidualMs = 39;
    expect(choosePlan(shaky, () => clean, [], true, 0.65).plan).toBe(clean.plan);
    expect(choosePlan(shaky, () => ({ ...clean, partial: true }), [], true, 0.65).plan).toBe(
      shaky.plan,
    );
  });

  it("rotates a verified short mix, skips failed drafts and replays the frozen opener history", () => {
    const catalog = runtime();
    for (let i = 0; i < 12; i++) {
      const id = seedTrack(catalog, {
        title: `Short ${i}`,
        artist: `DJ ${i}`,
        bpm: 174,
        camelot: "8A",
      });
      stubDescriptors(catalog, id, { energy: 0.6 });
    }
    const brief = { name: "Short", targetDurationMs: 390_000, seed: 101 };
    const first = catalog.service.createSetPlan(brief);
    expect(first.quality.readyForAudition).toBe(true);
    expect(first.explanation.openerSearch).toBeUndefined();
    expect(first.plan.entries.length).toBeLessThan(VARIETY_HISTORY_MIN_ENTRIES);
    const workflow = catalog.workflows.start({ brief, requestToken: crypto.randomUUID() });
    workflow.planId = first.plan.id;
    workflow.status = "failed";
    catalog.workflows.repository.save(workflow);
    expect(catalog.service.createSetPlan(brief).explanation.variety?.referencePlanIds).toEqual([]);
    workflow.status = "succeeded";
    workflow.result = {
      verified: true,
      master: "master.flac",
      listen: "listen.flac",
      trackCount: first.plan.entries.length,
      durationMs: 390_000,
    };
    catalog.workflows.repository.save(workflow);
    const second = catalog.service.createSetPlan(brief);
    expect(second.explanation.variety?.openerTrackIds).toEqual([first.plan.entries[0]!.trackId]);
    expect(second.explanation.variety?.repeatedTracks).toBe(0);
    expect(second.explanation.openerSearch).toHaveLength(2);
    const off = catalog.service.createSetPlan({
      ...brief,
      variety: { history: "off", referencePlanIds: [] },
    });
    expect(planFingerprint(off.plan)).toBe(planFingerprint(first.plan));
    const replay = catalog.service.createSetPlan({ ...brief, replayFromPlanId: second.plan.id });
    expect(planFingerprint(replay.plan)).toBe(planFingerprint(second.plan));
    expect(replay.explanation.variety?.openerTrackIds).toEqual([first.plan.entries[0]!.trackId]);
  });

  it("credits 8A → 9A → 10A without allowing a direct two-step jump", () => {
    const catalog = runtime();
    const ids = ["8A", "9A", "10A"].map((camelot) => {
      const id = seedTrack(catalog, { title: camelot, artist: camelot, bpm: 174, camelot });
      stubDescriptors(catalog, id, { energy: 0.6 });
      return id;
    });
    const result = catalog.service.createSetPlan({
      name: "Walk the wheel",
      startTrackId: ids[0]!,
      targetDurationMs: 390_000,
      explorationWeight: 0,
      qualityPolicy: "strict",
    });
    expect(result.plan.entries.map((e) => e.trackId)).toEqual(ids);
    const bridge = result.explanation.selected[1]!;
    expect(bridge.lookahead).toBeGreaterThan(0);
    expect(bridge.score.components.recentlyUsed === 0).toBe(true);
    expect(bridge.score.reasons).not.toContain("REPEATED_ARTIST");
  });

  it("recognizes recent families and ordered pairs across remixes without overruling pins", () => {
    const catalog = runtime();
    const [a, b, remix] = ["Opener", "Next", "Opener - Another Remix"].map((title, i) =>
      seedTrack(catalog, { title, artist: i === 1 ? "Second" : "First", bpm: 174, camelot: "8A" }),
    );
    const brief = { name: "Family", targetDurationMs: 270_000, explorationWeight: 0 };
    const first = createPlan(catalog, { ...brief, startTrackId: a!, endTrackId: b! });
    const variety = { referencePlanIds: [first.plan.id], strength: 1 };
    const repeat = createPlan(catalog, { ...brief, startTrackId: remix!, endTrackId: b!, variety });
    expect(repeat.plan.entries.map((e) => e.trackId)).toEqual([remix, b]);
    expect(repeat.explanation.variety).toMatchObject({ repeatedTracks: 2, repeatedPairs: 1 });
    expect(repeat.explanation.selected[0]!.score.reasons).toContain("RECENT_MIX_OPENER");
    const reverse = createPlan(catalog, {
      ...brief,
      startTrackId: b!,
      endTrackId: remix!,
      variety,
    });
    expect(reverse.explanation.variety?.repeatedPairs).toBe(0);
    expect(reverse.explanation.selected[0]!.score.reasons).not.toContain("RECENT_MIX_OPENER");
  });

  it("can fill a short strict brief even when a larger catalog filters down to three tracks", () => {
    const catalog = runtime();
    const ids = Array.from({ length: 14 }, (_, i) => {
      const id = seedTrack(catalog, {
        title: `Tool ${i}`,
        artist: `DJ ${i}`,
        bpm: 174,
        camelot: "9A",
        rating: i < 3 ? 4 : 1,
      });
      stubDescriptors(catalog, id, { energy: 0.6 });
      return id;
    });
    const result = catalog.service.createSetPlan({
      name: "Small selection",
      minRating: 2,
      targetDurationMs: 390_000,
      qualityPolicy: "strict",
    });
    expect(new Set(result.plan.entries.map((e) => e.trackId))).toEqual(new Set(ids.slice(0, 3)));
  });

  it("diversifies against explicit mixes, persists the history and keeps hard requests", () => {
    const catalog = runtime();
    for (let i = 0; i < 12; i += 1)
      seedTrack(catalog, {
        title: `Variety ${i}`,
        artist: `Artist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
      });
    const brief = { name: "Variety", targetDurationMs: 270_000, seed: 12, explorationWeight: 0 };
    const first = createPlan(catalog, brief);
    const nextBrief = { ...brief, variety: { referencePlanIds: [first.plan.id], strength: 1 } };
    const next = createPlan(catalog, nextBrief);
    const repeat = createPlan(catalog, nextBrief);
    expect(next.plan.entries.map((entry) => entry.trackId)).toEqual(
      repeat.plan.entries.map((entry) => entry.trackId),
    );
    expect(next.explanation.variety?.repeatedTracks).toBe(0);
    expect(catalog.setPlans.findById(next.plan.id)?.explanation.variety).toEqual(
      next.explanation.variety,
    );
    expect(catalog.setPlans.findById(next.plan.id)?.plan.handoffPolicy).toBe("dj-continuity-v1");
    const required = createPlan(catalog, {
      ...nextBrief,
      startTrackId: first.plan.entries[0]!.trackId,
    });
    expect(required.plan.entries[0]?.trackId).toBe(first.plan.entries[0]!.trackId);
    expect(required.explanation.variety?.repeatedTracks).toBeGreaterThan(0);
    expect(() =>
      createPlan(catalog, { ...brief, variety: { referencePlanIds: [crypto.randomUUID()] } }),
    ).toThrow();
  });

  it("auto-references recent plans and rotates prolific artists out", () => {
    const catalog = runtime();
    // One prolific artist plus a field of single-track artists. Twenty
    // soloists guarantee the second plan's slots can be filled with fresh
    // tracks even after the first plan consumed some, so the assertion
    // measures the rotation penalty rather than supply; the pinned opener
    // guarantees plan 1 actually contains Prolific history to rotate out.
    const prolificIds: string[] = [];
    for (let i = 0; i < 6; i += 1)
      prolificIds.push(
        seedTrack(catalog, {
          title: `Prolific ${i}`,
          artist: "Prolific",
          bpm: 174,
          camelot: "8A",
          energy: 5,
        }),
      );
    for (let i = 0; i < 20; i += 1)
      seedTrack(catalog, {
        title: `Solo ${i}`,
        artist: `Soloist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
      });
    const brief = { targetDurationMs: 1_050_000, seed: 3, explorationWeight: 0 };
    const first = createPlan(catalog, {
      ...brief,
      name: "Freshness",
      startTrackId: prolificIds[0],
    });
    expect(first.plan.entries.length).toBeGreaterThanOrEqual(8);
    expect(
      first.plan.entries.filter((entry) => prolificIds.includes(entry.trackId)).length,
    ).toBeGreaterThan(0);
    // Second plan: no explicit variety — the service auto-references the
    // recent plan, so Prolific tracks carry both track- and artist-level
    // penalties while unused soloists stay fresh.
    const second = createPlan(catalog, { ...brief, name: "Freshness 2" });
    const prolificInSecond = second.plan.entries.filter((entry) =>
      prolificIds.includes(entry.trackId),
    );
    expect(prolificInSecond.length).toBe(0);
  });
  it("builds a deterministic plan that honors start, end, and seed", () => {
    const catalog = runtime();
    const start = seedTrack(catalog, {
      title: "Opener",
      artist: "Alpha",
      bpm: 172,
      camelot: "8A",
      energy: 3,
    });
    seedTrack(catalog, { title: "Warm", artist: "Bravo", bpm: 173, camelot: "9A", energy: 5 });
    seedTrack(catalog, { title: "Peak", artist: "Charlie", bpm: 174, camelot: "10A", energy: 9 });
    seedTrack(catalog, { title: "Groove", artist: "Delta", bpm: 174, camelot: "11A", energy: 8 });
    const ending = seedTrack(catalog, {
      title: "The Nightfall",
      artist: "Technimatic",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });

    const first = createPlan(catalog, {
      name: "Liquid hour",
      targetDurationMs: 600_000,
      startTrackId: start,
      endTrackId: ending,
      preferredMoods: ["liquid"],
      artistRepeatSpacing: 1,
      seed: 1,
    });
    const second = createPlan(catalog, {
      name: "Liquid hour again",
      targetDurationMs: 600_000,
      startTrackId: start,
      endTrackId: ending,
      preferredMoods: ["liquid"],
      artistRepeatSpacing: 1,
      seed: 1,
    });

    expect(first.plan.entries[0]?.trackId).toBe(start);
    expect(first.plan.entries.at(-1)?.trackId).toBe(ending);
    expect(first.plan.schemaVersion).toBe(1);
    expect(second.plan.entries.map((entry) => entry.trackId)).toEqual(
      first.plan.entries.map((entry) => entry.trackId),
    );
    expect(planFingerprint(second.plan)).toBe(planFingerprint(first.plan));
    expect(first.explanation.selected.length).toBe(first.plan.entries.length);
    expect(first.validation.diagnostics.energyByEntry.length).toBe(first.plan.entries.length);
    expect(first.plan.handoffPolicy).toBe("dj-continuity-v1");
    expect(first.plan.rateRegionsVersion).toBe(2);
    expect(first.plan.targetBpm).toBeNull();
  });

  it("reports actual versus required durations on a short trim", () => {
    const track = {
      id: "short-trim",
      filePath: "short.wav",
      fileFingerprint: "short",
      artist: "A",
      title: "Short Trim",
      album: null,
      durationMs: 180_000,
      sampleRateHz: 44100,
      channels: 2,
      bpm: 174,
      bpmSource: "manual" as const,
      musicalKey: null,
      camelotKey: null,
      keySource: null,
      energy: 5,
      rating: 4,
      subgenres: [],
      moods: [],
      tags: [],
      notes: null,
      analysisStatus: "complete" as const,
      fileMissing: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const result = validateSetPlan(
      {
        schemaVersion: 1,
        id: crypto.randomUUID(),
        name: "Short",
        targetDurationMs: 60_000,
        targetBpm: null,
        requestedArc: [],
        entries: [
          {
            id: crypto.randomUUID(),
            trackId: track.id,
            order: 0,
            sourceStartMs: 0,
            sourceEndMs: 60_000,
            timelineStartMs: 0,
            playbackRate: 1,
            gainDb: 0,
            transitionToNext: null,
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      new Map([[track.id, track]]),
    );
    const trim = result.errors.find((issue) => issue.code === "INVALID_TRIM");
    expect(trim?.message).toContain("60000ms");
    expect(trim?.message).toContain("90000ms");
    expect(trim?.message).toContain("short by 30000ms");
  });

  it("stores a minutes duration request on the plan", () => {
    const catalog = runtime();
    seedTrack(catalog, { title: "Only", artist: "Solo", bpm: 174, camelot: "11A", energy: 5 });
    const created = createPlan(catalog, {
      name: "Twenty",
      targetDurationMinutes: 20,
      seed: 1,
    });
    expect(created.plan.targetDurationMs).toBe(1_200_000);
  });

  it("returns a partial plan when the library cannot fill an hour", () => {
    const catalog = runtime();
    seedTrack(catalog, { title: "Only", artist: "Solo", bpm: 174, camelot: "11A", energy: 5 });
    const created = createPlan(catalog, {
      name: "Too small",
      targetDurationMs: 3_600_000,
      seed: 1,
    });
    expect(created.partial).toBe(true);
    expect(created.plan.entries.length).toBeGreaterThan(0);
    expect(created.validation.warnings.some((issue) => issue.code === "DURATION_OFF_TARGET")).toBe(
      true,
    );
  });

  it("does not invent cue points and keeps manual BPM across a metadata update", () => {
    const catalog = runtime();
    const id = seedTrack(catalog, {
      title: "Cue Me",
      artist: "Echo",
      bpm: 174,
      camelot: "11A",
      energy: 5,
    });
    const cues = catalog.service.setCuePoints(id, [
      { type: "drop", positionMs: 32_000, label: "drop" },
    ]);
    expect(cues.cuePoints).toHaveLength(1);
    expect(cues.cuePoints[0]?.source).toBe("manual");
    const updated = catalog.service.updateTrackMetadata(id, { bpm: 175 });
    expect(updated.bpm).toBe(175);
    expect(updated.bpmSource).toBe("manual");
    const detail = catalog.service.getTrack(id);
    expect(detail.cuePoints).toHaveLength(1);
    const created = createPlan(catalog, {
      name: "cues",
      targetDurationMs: 150_000,
      seed: 2,
    });
    expect(created.plan.entries[0]?.transitionToNext?.outgoingCuePointId ?? null).toBeNull();
  });

  it("validates duplicates, unknown tracks, and artist spacing warnings", async () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "One",
      artist: "Same",
      bpm: 174,
      camelot: "11A",
      energy: 5,
    });
    const b = seedTrack(catalog, {
      title: "Two",
      artist: "Same",
      bpm: 186,
      camelot: "5A",
      energy: 9,
    });
    const created = createPlan(catalog, {
      name: "clashy",
      targetDurationMs: 300_000,
      startTrackId: a,
      endTrackId: b,
      artistRepeatSpacing: 1,
      seed: 1,
    });
    const validation = await catalog.service.validateSavedSetPlan(created.plan.id);
    expect(validation.warnings.some((issue) => issue.code === "ARTIST_REPEAT")).toBe(true);
    expect(validation.warnings.some((issue) => issue.code === "BPM_JUMP")).toBe(true);
    expect(validation.warnings.some((issue) => issue.code === "KEY_CLASH")).toBe(true);
  });

  it("updates, lists, and deletes a plan with confirm", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Left",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 4,
    });
    const b = seedTrack(catalog, {
      title: "Right",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 5,
    });
    const created = createPlan(catalog, {
      name: "Draft",
      targetDurationMs: 300_000,
      startTrackId: a,
      endTrackId: b,
      seed: 3,
    });
    const renamed = catalog.service.updateSetPlan({ setPlanId: created.plan.id, name: "Final" });
    expect(renamed.plan.name).toBe("Final");
    const listed = catalog.service.listSetPlans();
    expect(listed.plans.some((plan) => plan.id === created.plan.id)).toBe(true);
    const deleted = catalog.service.deleteSetPlan(created.plan.id, true);
    expect(deleted.deleted).toBe(true);
    expect(() => catalog.service.getSetPlan(created.plan.id)).toThrow();
  });

  it("clones a plan and optionally replans entries", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Left",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 4,
    });
    const b = seedTrack(catalog, {
      title: "Right",
      artist: "B",
      bpm: 176,
      camelot: "12A",
      energy: 8,
    });
    const created = createPlan(catalog, {
      name: "Original",
      targetDurationMs: 300_000,
      startTrackId: a,
      endTrackId: b,
      seed: 3,
    });
    const copied = catalog.service.cloneSetPlan({
      setPlanId: created.plan.id,
      name: "Copy",
    });
    expect(copied.plan.id).not.toBe(created.plan.id);
    expect(copied.plan.name).toBe("Copy");
    expect(copied.plan.entries.map((entry) => entry.trackId)).toEqual(
      created.plan.entries.map((entry) => entry.trackId),
    );
    expect(copied.plan.entries[0]?.playbackRate).toBe(created.plan.entries[0]?.playbackRate);
    const replanned = catalog.service.cloneSetPlan({
      setPlanId: created.plan.id,
      name: "Replan",
      replan: true,
    });
    expect(replanned.plan.id).not.toBe(created.plan.id);
    expect(replanned.plan.entries.map((entry) => entry.trackId)).toEqual(
      created.plan.entries.map((entry) => entry.trackId),
    );
  });

  it("keeps a pinned gain across edits and re-derives unpinned manual edits (L01)", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Loud",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "Quiet",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
    });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174 });
    stubDescriptors(catalog, b, { energy: 0.7 }, { bpm: 174 });
    catalog.analyses.upsert({
      ...catalog.analyses.findByTrackId(a)!,
      integratedLufs: -8,
    });
    catalog.analyses.upsert({
      ...catalog.analyses.findByTrackId(b)!,
      integratedLufs: -16,
    });
    const created = createPlan(catalog, {
      name: "Levels",
      targetDurationMs: 300_000,
      startTrackId: a,
      endTrackId: b,
      seed: 1,
    });
    expect(created.plan.entries[0]?.gainDb).toBe(-4);
    expect(created.plan.entries[1]?.gainDb).toBe(3);
    expect(created.plan.entries[0]?.gainSource).toBe("derived");
    // A raw stored edit (the shape of the 19 October manual SQL fix)
    // carries NO provenance: it is not an invented pin, so a replan
    // clone re-derives it under the current policy.
    const edited = {
      ...created.plan,
      entries: created.plan.entries.map((entry, index) =>
        index === 0 ? { ...entry, gainDb: -1.25 } : entry,
      ),
    };
    catalog.setPlans.save(edited, 1, created.explanation);
    const replanned = catalog.service.cloneSetPlan({
      setPlanId: created.plan.id,
      name: "Levels replan",
      replan: true,
    });
    expect(replanned.plan.entries[0]?.gainDb).toBe(-4);
    expect(replanned.plan.entries[1]?.gainDb).toBe(3);
    // The deliberate pin (setGain) survives every rebuild verbatim.
    const pinned = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      setGain: { entryId: created.plan.entries[0]!.id, gainDb: -1.25 },
    });
    expect(pinned.plan.entries[0]?.gainDb).toBe(-1.25);
    expect(pinned.plan.entries[0]?.gainSource).toBe("pinned");
    expect(pinned.plan.entries[0]?.gainTrackId).toBe(a);
    const replannedPinned = catalog.service.cloneSetPlan({
      setPlanId: created.plan.id,
      name: "Levels pinned replan",
      replan: true,
    });
    expect(replannedPinned.plan.entries[0]?.gainDb).toBe(-1.25);
    expect(replannedPinned.plan.entries[1]?.gainDb).toBe(3);
    // clearGain removes the pin; the gain re-derives.
    const cleared = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      clearGain: { entryId: created.plan.entries[0]!.id },
    });
    expect(cleared.plan.entries[0]?.gainDb).toBe(-4);
    expect(cleared.plan.entries[0]?.gainSource).toBe("derived");
  });

  it("ranks compatible neighbours above distant keys", () => {
    const catalog = runtime();
    const source = seedTrack(catalog, {
      title: "Source",
      artist: "X",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const near = seedTrack(catalog, {
      title: "Near",
      artist: "Y",
      bpm: 174,
      camelot: "12A",
      energy: 7,
    });
    seedTrack(catalog, { title: "Far", artist: "Z", bpm: 160, camelot: "5A", energy: 2 });
    const ranked = catalog.service.findCompatibleTracks({ sourceTrackId: source, direction: "up" });
    expect(ranked.candidates[0]?.track.id).toBe(near);
  });
});

describe("planner tempo matching", () => {
  function gridTrack(
    bpm: number,
    energy = 5,
    extra: Partial<TimelineAnalysis> = {},
  ): TimelineTrack {
    return {
      id: crypto.randomUUID(),
      durationMs: 180_000,
      energy,
      bpm,
      camelotKey: null,
      analysis: {
        gridOk: true,
        bpm,
        canonicalBpm: bpm,
        bpmHint: null,
        bpmHintConfidence: null,
        suggestedEnergy: energy,
        introStartMs: 0,
        outroStartMs: 140_000,
        outroEndMs: 180_000,
        introLenMs: 30_000,
        outroLenMs: 40_000,
        sections: [],
        downbeatTimesMs: [],
        downbeatConfidence: null,
        audioStartMs: 0,
        audioEndMs: 180_000,
        mixInMs: 0,
        mixOutMs: 140_000,
        headEnergy: 0.3,
        tailEnergy: 0.4,
        integratedLufs: null,
        keyConfidence: null,
        ...extra,
      },
    };
  }

  it("locks a 174/176 pair to the outgoing integer instead of averaging to 175", () => {
    const a = gridTrack(174, 4);
    const b = gridTrack(176, 9);
    const chosen = chooseTransition(a, b);
    expect(["bass_swap", "phrase_mix"]).toContain(chosen.transition.type);
    expect(chosen.targetBpm).toBe(174);
    expect(chosen.transition.parameters.targetBpm).toBe(174);
    expect(chosen.outgoingRate).toBe(1);
    expect(chosen.incomingRate).toBeCloseTo(174 / 176, 5);
    expect(Math.abs(chosen.incomingRate - 1)).toBeLessThanOrEqual(0.03);
    const entries = buildEntries([a, b]);
    expect(entries[0]?.playbackRate).toBe(1);
    expect(entries[1]?.playbackRate).toBeCloseTo(174 / 176, 5);
  });

  it("keeps a locked middle deck's absolute rate when solving the next pair", () => {
    const a = gridTrack(176);
    const b = gridTrack(172);
    const chosen = chooseTransition(a, b, { outgoingEffectiveBpm: 174 });
    expect(chosen.outgoingRate).toBeCloseTo(174 / 176, 10);
    expect(chosen.incomingRate).toBeCloseTo(174 / 172, 10);
  });

  it("preserves explicit short source windows and records the actual join", () => {
    const a = gridTrack(174);
    const b = gridTrack(174, 5, { manualMixInMs: 120_000 });
    const entries = buildEntries([a, b]);
    expect(entries[1]!.sourceStartMs).toBe(120_000);
    expect(entries[0]!.transitionToNext!.parameters.mixInMs).toBe(120_000);
    // gridTrack fixtures carry no fingerprints, so the contract records an
    // explicit unresolved outcome - a join DECISION exists either way.
    expect(
      entries[0]!.transitionToNext!.parameters.resolvedJoin != null ||
        entries[0]!.transitionToNext!.parameters.joinResolution != null,
    ).toBe(true);
  });

  it("uses the body loudness for gains whenever a series exists, integrated only as fallback (Q04 owner decision)", () => {
    // Owner decision (18 Oct): always prefer the section-aware value -
    // it is the more truthful input, the A/B showed the change is
    // inaudible on the current library, and scoring already prefers it.
    // The set reference is the median of the same inputs.
    const anchor = gridTrack(174);
    anchor.analysis!.integratedLufs = -10;
    anchor.analysis!.bodyShortTermLufs = -10;

    // Body differs from integrated: BODY drives the gain (always, not
    // just beyond a threshold).
    const outlier = gridTrack(174);
    outlier.analysis!.integratedLufs = -14;
    outlier.analysis!.bodyShortTermLufs = -10;
    const entriesOutlier = buildEntries([outlier, anchor]);
    // Reference median(-10, -10) = -10; gain = -10 - (-10) = 0, NOT
    // reference - integrated.
    expect(entriesOutlier[0]!.gainDb).toBe(0);
    expect(entriesOutlier[1]!.gainDb).toBe(0);

    // Sub-threshold disagreement: BODY still drives the gain.
    const near = gridTrack(174);
    near.analysis!.integratedLufs = -11;
    near.analysis!.bodyShortTermLufs = -10;
    const entriesNear = buildEntries([near, anchor]);
    // Reference median(-10, -10) = -10; gain = 0 for both - the
    // whole-track value (-11, which would give +0.5) no longer participates.
    expect(entriesNear[0]!.gainDb).toBe(0);
    expect(entriesNear[1]!.gainDb).toBe(0);

    // No series stored: integrated remains the input (unknown stays
    // handled by the existing null path).
    const legacy = gridTrack(174);
    legacy.analysis!.integratedLufs = -12;
    const entriesLegacy = buildEntries([legacy, anchor]);
    // Reference median of (-12, -10) = -11 (even count averages); gains
    // +1 / -1 from integrated values alone.
    expect(entriesLegacy[0]!.gainDb).toBe(1);
    expect(entriesLegacy[1]!.gainDb).toBe(-1);
  });

  it("stamps the resolved-join contract at resolution (Q03)", () => {
    const a = { ...gridTrack(174), fileFingerprint: "fp-alpha" };
    const b = { ...gridTrack(174, 5), fileFingerprint: "fp-bravo" };
    const entries = buildEntries([a, b]);
    const params = entries[0]!.transitionToNext!.parameters;
    const context = params.resolvedJoin as
      | {
          schemaVersion: number;
          policyVersion: number;
          geometry: { joinOutputAnchorMs: number; outgoingRate: number };
          evidence: { outgoingFingerprint: string };
        }
      | undefined;
    expect(context).toBeTruthy();
    // The stamped join anchor IS the next entry's timeline position - the
    // same anchor the renderer honors since 06371da.
    expect(context!.geometry.joinOutputAnchorMs).toBeCloseTo(entries[1]!.timelineStartMs, 6);
    expect(context!.geometry.outgoingRate).toBe(1);
    expect(context!.evidence.outgoingFingerprint).toBe("fp-alpha");
    expect(context!.schemaVersion).toBe(1);
    // Version 3 resolves profile geometry from the placed overlap clock.
    expect(context!.policyVersion).toBe(3);
    // Retired: the legacy flag is no longer stamped beside the contract.
    expect(params.recipeVersion).toBeUndefined();
  });

  it("records an unresolved outcome when join evidence is missing (Q03)", () => {
    // gridTrack carries no fingerprint: the contract must record the
    // explicit unresolved reason rather than stamp a resolved-looking join.
    const entries = buildEntries([gridTrack(174), gridTrack(174)]);
    const outcome = entries[0]!.transitionToNext!.parameters.joinResolution as
      { status: string; reason: string } | undefined;
    expect(outcome).toBeTruthy();
    expect(outcome!.status).toBe("unresolved");
    expect(outcome!.reason).toBe("missing-evidence");
    expect(entries[0]!.transitionToNext!.parameters.resolvedJoin).toBeUndefined();
  });

  it("extends a drop-anchored tail to 90s without moving mix-in", () => {
    const track = gridTrack(174, 5, { audioEndMs: 240_000, mixOutMs: 160_000 });
    track.durationMs = 240_000;
    const window = musicalWindow(track, 44_000, 1, false, { mixInMs: 140_000, mixOutMs: 160_000 });
    expect(window.sourceStartMs).toBe(140_000);
    expect(window.sourceEndMs - window.sourceStartMs).toBeGreaterThanOrEqual(90_000);
  });

  it("keeps a 174+174+176 chain at 174 and only stretches the 176", () => {
    const entries = buildEntries([gridTrack(174), gridTrack(174), gridTrack(176)]);
    expect(entries[0]?.playbackRate).toBe(1);
    expect(entries[1]?.playbackRate).toBe(1);
    expect(entries[2]?.playbackRate).toBeCloseTo(174 / 176, 5);
    expect(entries[0]?.transitionToNext?.parameters.targetBpm).toBe(174);
    expect(entries[1]?.transitionToNext?.parameters.targetBpm).toBe(174);
  });

  it("floats a 175/175 pair instead of pulling it to 174", () => {
    const entries = buildEntries([gridTrack(175), gridTrack(175)]);
    expect(entries[0]?.playbackRate).toBe(1);
    expect(entries[1]?.playbackRate).toBe(1);
    expect(entries[0]?.transitionToNext?.parameters.targetBpm).toBe(175);
  });

  it("still locks 175/175 when the brief sets targetBpm", () => {
    const entries = buildEntries([gridTrack(175), gridTrack(175)], undefined, undefined, {
      targetBpm: 174,
    });
    expect(entries[0]?.playbackRate).toBeCloseTo(174 / 175, 5);
    expect(entries[1]?.playbackRate).toBeCloseTo(174 / 175, 5);
    expect(entries[0]?.transitionToNext?.parameters.targetBpm).toBe(174);
  });

  it("stretches from the analyzed grid BPM, not published canonical", () => {
    const memory = gridTrack(176, 8, { bpm: 175, canonicalBpm: 176 });
    const hayling = gridTrack(174, 8);
    const chosen = chooseTransition(memory, hayling, { chainTargetBpm: 174 });
    expect(chosen.targetBpm).toBe(174);
    expect(chosen.outgoingRate).toBeCloseTo(174 / 175, 5);
    expect(chosen.incomingRate).toBe(1);
    const entries = buildEntries([memory, hayling, gridTrack(174)], undefined, undefined, {
      targetBpm: 174,
    });
    expect(entries[0]?.playbackRate).toBeCloseTo(174 / 175, 5);
    expect(entries[1]?.playbackRate).toBe(1);
    expect(entries[2]?.playbackRate).toBe(1);
    const rate = 174 / 175;
    const overlap = entries[0]!.transitionToNext!.durationMs;
    const source = entries[0]!.sourceEndMs - entries[0]!.sourceStartMs;
    expect(playableOutputMs(entries[0]!)).toBeCloseTo(source - overlap * rate + overlap, 5);
    expect(playableOutputMs(entries[0]!)).toBeLessThan(source / rate - 1);
    expect(planDurationMs(entries)).toBeGreaterThan(0);
  });

  it("meets a 170/178 pair at 174 instead of crossfading", () => {
    // Each deck is within ±3% of the meeting tempo even though the decks are
    // 4.5% apart. The old direct-ratio gate rejected this pair.
    const chosen = chooseTransition(gridTrack(170), gridTrack(178));
    expect(["bass_swap", "phrase_mix"]).toContain(chosen.transition.type);
    expect(chosen.targetBpm).toBe(174);
    expect(chosen.outgoingRate).toBeCloseTo(174 / 170, 5);
    expect(chosen.incomingRate).toBeCloseTo(174 / 178, 5);
  });

  it("meets a 174/182 pair at 178 with both decks inside 3%", () => {
    const chosen = chooseTransition(gridTrack(174), gridTrack(182));
    expect(["bass_swap", "phrase_mix"]).toContain(chosen.transition.type);
    expect(chosen.targetBpm).toBe(178);
    expect(chosen.outgoingRate).toBeCloseTo(178 / 174, 5);
    expect(chosen.incomingRate).toBeCloseTo(178 / 182, 5);
  });

  it("falls back to an 8s crossfade when 174/186 cannot lock within 3%", () => {
    const chosen = chooseTransition(gridTrack(174), gridTrack(186));
    expect(chosen.transition.type).toBe("crossfade");
    expect(chosen.outgoingRate).toBe(1);
    expect(chosen.incomingRate).toBe(1);
    expect(chosen.transition.parameters.reason).toBe("tempo-out-of-range");
    expect(chosen.transition.durationMs).toBe(8_000);
  });

  it("uses an 8s crossfade for a 125/174 pair", () => {
    const chosen = chooseTransition(gridTrack(125), gridTrack(174));
    expect(chosen.transition.type).toBe("crossfade");
    expect(chosen.transition.durationMs).toBe(8_000);
    expect(chosen.transition.parameters.reason).toBe("tempo-out-of-range");
  });

  it("uses an 8s crossfade when grids are missing and tempos disagree", () => {
    const outgoing = gridTrack(125, 5, { gridOk: false });
    const incoming = gridTrack(174, 5, { gridOk: false });
    const chosen = chooseTransition(outgoing, incoming);
    expect(chosen.transition.type).toBe("crossfade");
    expect(chosen.transition.durationMs).toBe(8_000);
    expect(chosen.transition.parameters.reason).toBe("outgoing-grid-rejected");
  });

  it("uses outgoing-grid-rejected when BPMs match but grids are rejected", () => {
    const outgoing = gridTrack(174, 5, { gridOk: false });
    const incoming = gridTrack(174, 5, { gridOk: false });
    const chosen = chooseTransition(outgoing, incoming);
    expect(chosen.transition.type).toBe("crossfade");
    expect(chosen.transition.parameters.reason).toBe("outgoing-grid-rejected");
    expect(chosen.transition.durationMs).toBe(30_000);
  });

  it("uses incoming-grid-rejected when only the incoming grid fails", () => {
    const outgoing = gridTrack(174, 5);
    const incoming = gridTrack(174, 5, { gridOk: false });
    const chosen = chooseTransition(outgoing, incoming);
    expect(chosen.transition.parameters.reason).toBe("incoming-grid-rejected");
  });

  it("uses missing-bpm when canonical tempo is absent", () => {
    const outgoing = gridTrack(174, 5, { bpm: null, canonicalBpm: null });
    outgoing.bpm = null;
    const incoming = gridTrack(174, 5);
    const chosen = chooseTransition(outgoing, incoming);
    expect(chosen.transition.parameters.reason).toBe("missing-bpm");
  });

  it("uses a phrase mix for a drop-headed incoming regardless of suggestedEnergy", () => {
    const outgoing = gridTrack(174, 9, {
      suggestedEnergy: 9,
      tailEnergy: 0.3,
      sections: [
        {
          type: "drop",
          startMs: 20_000,
          endMs: 140_000,
          startBar: null,
          endBar: null,
          confidence: 0.8,
          sectionEnergy: 0.9,
        },
      ],
    });
    const incoming = gridTrack(174, 2, {
      suggestedEnergy: 2,
      mixInMs: 16_000,
      manualMixInMs: 16_000,
      headEnergy: 0.85,
      sections: [
        {
          type: "intro",
          startMs: 0,
          endMs: 16_000,
          startBar: null,
          endBar: null,
          confidence: 0.7,
          sectionEnergy: 0.15,
        },
        {
          type: "drop",
          startMs: 16_000,
          endMs: 80_000,
          startBar: null,
          endBar: null,
          confidence: 0.8,
          sectionEnergy: 0.85,
        },
      ],
    });
    expect(chooseTransition(outgoing, incoming).transition.type).toBe("phrase_mix");
    expect(chooseTransition(outgoing, incoming).transition.parameters.reason).toBe(
      "continuity-window",
    );
  });

  it("picks phrase_mix for a quiet intro even when both tracks are energy 9", () => {
    const outgoing = gridTrack(174, 9, {
      suggestedEnergy: 9,
      tailEnergy: 0.25,
      mixOutMs: 140_000,
      sections: [
        {
          type: "outro",
          startMs: 140_000,
          endMs: 180_000,
          startBar: null,
          endBar: null,
          confidence: 0.7,
          sectionEnergy: 0.25,
        },
      ],
    });
    const incoming = gridTrack(174, 9, {
      suggestedEnergy: 9,
      mixInMs: 0,
      headEnergy: 0.2,
      sections: [
        {
          type: "intro",
          startMs: 0,
          endMs: 40_000,
          startBar: null,
          endBar: null,
          confidence: 0.7,
          sectionEnergy: 0.2,
        },
        {
          type: "drop",
          startMs: 40_000,
          endMs: 120_000,
          startBar: null,
          endBar: null,
          confidence: 0.8,
          sectionEnergy: 0.9,
        },
      ],
    });
    expect(chooseTransition(outgoing, incoming).transition.type).toBe("phrase_mix");
  });

  it("uses a phrase mix when both tail and head are hot", () => {
    const outgoing = gridTrack(174, 4, {
      suggestedEnergy: 4,
      tailEnergy: 0.72,
      sections: [
        {
          type: "breakdown",
          startMs: 120_000,
          endMs: 160_000,
          startBar: null,
          endBar: null,
          confidence: 0.7,
          sectionEnergy: 0.72,
        },
      ],
    });
    const incoming = gridTrack(174, 4, {
      suggestedEnergy: 4,
      mixInMs: 8_000,
      headEnergy: 0.7,
      sections: [
        {
          type: "build",
          startMs: 0,
          endMs: 20_000,
          startBar: null,
          endBar: null,
          confidence: 0.7,
          sectionEnergy: 0.7,
        },
      ],
    });
    expect(chooseTransition(outgoing, incoming).transition.type).toBe("phrase_mix");
  });

  it("keeps a 174/175/176 chain monotone and within 3%", () => {
    const entries = buildEntries([gridTrack(174), gridTrack(175), gridTrack(176)]);
    const rates = entries.map((entry) => entry.playbackRate);
    expect(rates[0]!).toBeGreaterThanOrEqual(rates[1]!);
    expect(rates[1]!).toBeGreaterThanOrEqual(rates[2]!);
    const canons = [174, 175, 176];
    for (let i = 0; i < rates.length; i += 1) {
      expect(Math.abs(rates[i]! - 1)).toBeLessThanOrEqual(0.03);
      const effective = canons[i]! * rates[i]!;
      expect(Math.abs(effective / canons[i]! - 1)).toBeLessThanOrEqual(0.03);
    }
  });

  it("matches levels to the set median LUFS and clamps", () => {
    const loud = gridTrack(174, 5, { integratedLufs: -8 });
    const mid = gridTrack(174, 5, { integratedLufs: -12 });
    const quiet = gridTrack(174, 5, { integratedLufs: -16 });
    const entries = buildEntries([loud, mid, quiet]);
    expect(entries.map((entry) => entry.gainDb)).toEqual([-4, 0, 3]);
  });

  it("does not LUFS-boost a track whose true peak is already over 0 dBTP", () => {
    const hotQuiet = gridTrack(174, 5, { integratedLufs: -16, truePeakDb: 3 });
    const mid = gridTrack(174, 5, { integratedLufs: -12, truePeakDb: -1 });
    const entries = buildEntries([hotQuiet, mid]);
    expect(entries[0]?.gainDb).toBe(-3);
    expect(entries[0]?.transitionToNext?.parameters.levelMatchWarning).toBe("true-peak-headroom");
    expect(levelMatchGainDb(-16, -12, 3)).toEqual({ gainDb: -3, warning: "true-peak-headroom" });
    expect(levelMatchGainDb(-16, -12, 0.8)).toEqual({
      gainDb: -0.8,
      warning: "true-peak-headroom",
    });
    expect(levelMatchGainDb(-13, -12, -2)).toEqual({ gainDb: 1, warning: null });
  });

  it("leaves gain at 0 and warns when LUFS is missing", () => {
    const known = gridTrack(174, 5, { integratedLufs: -12 });
    const unknown = gridTrack(174, 5, { integratedLufs: null });
    const entries = buildEntries([known, unknown]);
    expect(entries[1]?.gainDb).toBe(0);
    expect(entries[0]?.transitionToNext?.parameters.levelMatchWarning).toBeUndefined();
    const onlyUnknown = buildEntries([unknown, known]);
    expect(onlyUnknown[0]?.gainDb).toBe(0);
    expect(onlyUnknown[0]?.transitionToNext?.parameters.levelMatchWarning).toBe("missing-lufs");
  });

  it("preserves a pinned gainDb on re-plan and re-derives unpinned edits (L01)", () => {
    const a = gridTrack(174, 5, { integratedLufs: -8 });
    const b = gridTrack(174, 5, { integratedLufs: -16 });
    const first = buildEntries([a, b]);
    expect(first[0]?.gainDb).toBe(-4);
    // A deliberate pin (what setGain stamps) survives verbatim.
    const pinned = new Map([
      [
        a.id,
        {
          ...first[0]!,
          gainDb: -1.5,
          gainSource: "pinned" as const,
          gainTrackId: a.id,
          gainPolicy: 1,
        },
      ],
      [b.id, first[1]!],
    ]);
    const again = buildEntries([a, b], undefined, pinned);
    expect(again[0]?.gainDb).toBe(-1.5);
    expect(again[1]?.gainDb).toBe(first[1]?.gainDb);
    // A pin stamped for a DIFFERENT track never applies here (binding).
    const misbound = new Map([
      [
        a.id,
        {
          ...first[0]!,
          gainDb: -1.5,
          gainSource: "pinned" as const,
          gainTrackId: crypto.randomUUID(),
          gainPolicy: 1,
        },
      ],
      [b.id, first[1]!],
    ]);
    const rebound = buildEntries([a, b], undefined, misbound);
    expect(rebound[0]?.gainDb).toBe(-4);
    // An unmarked stored edit (the manual-SQL shape) is not a pin: it
    // re-derives under the current policy.
    const unmarked = new Map([
      [a.id, { ...first[0]!, gainDb: -1.5 }],
      [b.id, first[1]!],
    ]);
    const derived = buildEntries([a, b], undefined, unmarked);
    expect(derived[0]?.gainDb).toBe(-4);
  });

  it("preserves a manual playbackRate on re-plan", () => {
    const a = gridTrack(174);
    const b = gridTrack(176);
    const first = buildEntries([a, b]);
    expect(first[1]?.playbackRate).not.toBe(1);
    const prior = new Map([
      [a.id, { ...first[0]!, playbackRate: 1.01 }],
      [b.id, first[1]!],
    ]);
    const again = buildEntries([a, b], undefined, prior);
    expect(again[0]?.playbackRate).toBe(1.01);
  });

  it("copies canonicalBpm into the timeline view", () => {
    const timeline = analysisToTimeline(
      {
        gridRejected: false,
        bpm: 174.2,
        bpmConfidence: 0.8,
        descriptors: { suggestedEnergy: 7 },
        sections: [
          { type: "intro", startMs: 0, endMs: 20_000 },
          { type: "outro", startMs: 140_000, endMs: 180_000 },
        ],
      },
      174,
    );
    expect(timeline?.canonicalBpm).toBe(174);
    expect(timeline?.introLenMs).toBe(20_000);
    expect(timeline?.outroLenMs).toBe(40_000);
    expect(timeline?.gridOk).toBe(true);
    expect(timeline?.mixOutMs).toBe(140_000);
    expect(timeline?.mixInMs).toBe(0);
  });

  it("skips a silent outro and mixes out of the last energetic breakdown", () => {
    const timeline = analysisToTimeline(
      {
        gridRejected: false,
        bpm: 174,
        bpmConfidence: 0.8,
        descriptors: { suggestedEnergy: 7, audioStartMs: 0, audioEndMs: 242_800 },
        sections: [
          { type: "intro", startMs: 0, endMs: 20_000, sectionEnergy: 0.3 },
          { type: "drop", startMs: 20_000, endMs: 180_000, sectionEnergy: 0.9 },
          { type: "breakdown", startMs: 198_600, endMs: 242_000, sectionEnergy: 0.4 },
          { type: "outro", startMs: 242_000, endMs: 264_840, sectionEnergy: 0 },
        ],
      },
      174,
      [],
      264_840,
    );
    expect(timeline?.mixOutMs).toBe(198_600);
    expect(timeline?.tailEnergy).toBe(0.4);
  });

  it("builds windows from outro/intro and keeps the planned mix-in", () => {
    const section = (
      type: TrackSection["type"],
      startMs: number,
      endMs: number,
      sectionEnergy: number,
    ): TrackSection => ({
      type,
      startMs,
      endMs,
      startBar: null,
      endBar: null,
      confidence: 0.7,
      sectionEnergy,
    });
    const outgoing = gridTrack(174, 5, {
      audioStartMs: 0,
      audioEndMs: 240_000,
      mixInMs: 150_000,
      mixOutMs: 200_000,
      introStartMs: 150_000,
      introLenMs: 16_000,
      outroStartMs: 200_000,
      outroEndMs: 240_000,
      outroLenMs: 16_000,
      sections: [
        section("intro", 150_000, 170_000, 0.3),
        section("drop", 170_000, 200_000, 0.9),
        section("outro", 200_000, 216_000, 0.4),
      ],
    });
    outgoing.durationMs = 240_000;
    const incoming = gridTrack(174, 5, {
      audioStartMs: 0,
      audioEndMs: 240_000,
      mixInMs: 16_000,
      mixOutMs: 200_000,
      introStartMs: 16_000,
      introLenMs: 16_000,
      sections: [section("intro", 16_000, 32_000, 0.3), section("drop", 32_000, 200_000, 0.9)],
    });
    incoming.durationMs = 240_000;
    const entries = buildEntries([outgoing, incoming]);
    const overlap = entries[0]!.transitionToNext!.durationMs;
    expect(entries[0]!.sourceEndMs).toBe(Math.min(200_000 + overlap, 240_000));
    expect(entries[1]!.sourceStartMs).toBe(16_000);
    expect(entries[0]!.sourceStartMs).toBe(150_000);
    expect(entries[0]!.transitionToNext?.parameters.mixOutMs).toBe(200_000);
    expect(entries[0]!.transitionToNext?.parameters.mixInMs).toBe(16_000);
  });

  function phraseGrid(
    bpm: number,
    camelot: string | null,
    extra: Partial<TimelineAnalysis> = {},
  ): TimelineTrack {
    const bar = (4 * 60_000) / bpm;
    const section = (
      type: TrackSection["type"],
      startBar: number,
      endBar: number,
      sectionEnergy: number,
    ): TrackSection => ({
      type,
      startMs: Math.round(startBar * bar),
      endMs: Math.round(endBar * bar),
      startBar,
      endBar,
      confidence: 0.8,
      sectionEnergy,
    });
    const endBar = 80;
    return {
      id: crypto.randomUUID(),
      durationMs: Math.round(endBar * bar),
      energy: 6,
      bpm,
      camelotKey: camelot,
      analysis: {
        gridOk: true,
        bpm,
        canonicalBpm: bpm,
        bpmHint: null,
        bpmHintConfidence: null,
        suggestedEnergy: 6,
        introStartMs: 0,
        outroStartMs: Math.round(72 * bar),
        outroEndMs: Math.round(endBar * bar),
        introLenMs: Math.round(16 * bar),
        outroLenMs: Math.round(8 * bar),
        sections: [
          section("intro", 0, 16, 0.2),
          section("build", 16, 48, 0.25),
          section("drop", 48, 80, 0.9),
        ],
        downbeatTimesMs: Array.from({ length: endBar * 4 + 1 }, (_, i) =>
          Math.round((i * bar) / 4),
        ),
        downbeatConfidence: 1,
        audioStartMs: 0,
        audioEndMs: Math.round(endBar * bar),
        mixInMs: 0,
        mixOutMs: Math.round(48 * bar),
        headEnergy: 0.2,
        tailEnergy: 0.9,
        integratedLufs: null,
        keyConfidence: null,
        ...extra,
      },
    };
  }

  it("stamps sustain on a 32-bar drop-anchored landing", () => {
    const bar = (4 * 60_000) / 174;
    const outgoing = phraseGrid(174, "8A", {
      sections: [
        {
          type: "drop",
          startMs: Math.round(16 * bar),
          endMs: Math.round(48 * bar),
          startBar: 16,
          endBar: 48,
          confidence: 0.8,
          sectionEnergy: 0.9,
        },
        {
          type: "outro",
          startMs: Math.round(48 * bar),
          endMs: Math.round(72 * bar),
          startBar: 48,
          endBar: 72,
          confidence: 0.8,
          sectionEnergy: 0.2,
        },
      ],
    });
    const incoming = phraseGrid(174, "9A");
    const chosen = chooseTransition(outgoing, incoming, { dropAnchored: true });
    expect(chosen.transition.parameters.intent).toBe("sustain");
    expect(chosen.transition.parameters.barCount).toBe(32);
    expect(chosen.window?.exitKind).toBe("dropLanding");
  });

  it("stamps sustain on a sequential kit-on join", () => {
    const bar = (4 * 60_000) / 174;
    const outgoing = phraseGrid(174, "8A", {
      sections: [
        {
          type: "drop",
          startMs: Math.round(16 * bar),
          endMs: Math.round(48 * bar),
          startBar: 16,
          endBar: 48,
          confidence: 0.8,
          sectionEnergy: 0.9,
        },
        {
          type: "outro",
          startMs: Math.round(48 * bar),
          endMs: Math.round(72 * bar),
          startBar: 48,
          endBar: 72,
          confidence: 0.8,
          sectionEnergy: 0.2,
        },
      ],
    });
    const incoming = phraseGrid(174, "9A", {
      sections: [
        {
          type: "intro",
          startMs: 0,
          endMs: Math.round(16 * bar),
          startBar: 0,
          endBar: 16,
          confidence: 0.8,
          sectionEnergy: 0.2,
        },
        {
          type: "build",
          startMs: Math.round(16 * bar),
          endMs: Math.round(48 * bar),
          startBar: 16,
          endBar: 48,
          confidence: 0.8,
          sectionEnergy: 0.7,
        },
        {
          type: "drop",
          startMs: Math.round(48 * bar),
          endMs: Math.round(80 * bar),
          startBar: 48,
          endBar: 80,
          confidence: 0.8,
          sectionEnergy: 0.9,
        },
      ],
    });
    const chosen = chooseTransition(outgoing, incoming, { dropAnchored: true });
    expect(["landing", "sequential"]).toContain(chosen.transition.parameters.phraseShape);
    expect(chosen.transition.parameters.intent).toBe("sustain");
    expect(chosen.transition.parameters.barCount).toBeGreaterThanOrEqual(16);
  });

  it("keeps a drop landing as sustain", () => {
    const outgoing = phraseGrid(174, "8A", {
      sections: [
        {
          type: "drop",
          startMs: Math.round(16 * ((4 * 60_000) / 174)),
          endMs: Math.round(80 * ((4 * 60_000) / 174)),
          startBar: 16,
          endBar: 80,
          confidence: 0.8,
          sectionEnergy: 0.9,
        },
      ],
    });
    const incoming = phraseGrid(174, "9A");
    const chosen = chooseTransition(outgoing, incoming, { dropAnchored: true });
    expect(chosen.window?.exitKind).toBe("dropLanding");
    expect(chosen.transition.parameters.phraseShape).toBe("landing");
    expect(chosen.transition.parameters.barCount).toBeGreaterThanOrEqual(16);
    expect(chosen.transition.parameters.intent).toBe("sustain");
  });

  it("does not shorten a DJ key-clash join to 8 bars", () => {
    const outgoing = phraseGrid(174, "8A", {
      sections: [
        {
          type: "drop",
          startMs: Math.round(16 * ((4 * 60_000) / 174)),
          endMs: Math.round(80 * ((4 * 60_000) / 174)),
          startBar: 16,
          endBar: 80,
          confidence: 0.8,
          sectionEnergy: 0.9,
        },
      ],
    });
    const incoming = phraseGrid(174, "11A");
    const chosen = chooseTransition(outgoing, incoming);
    expect(chosen.transition.parameters.keyClash).toBe(true);
    expect(chosen.transition.parameters.barCount).toBeGreaterThanOrEqual(16);
  });

  it("does not shorten a relative or adjacent-same-mode join", () => {
    const outgoing = phraseGrid(174, "5A");
    const relative = chooseTransition(outgoing, phraseGrid(174, "5B"));
    expect(relative.transition.parameters.keyClash).toBeUndefined();
    expect(relative.transition.parameters.barCount).not.toBe(8);
    const adjacent = chooseTransition(outgoing, phraseGrid(174, "6A"));
    expect(adjacent.transition.parameters.keyClash).toBeUndefined();
  });

  it("does not move a drop-anchored incoming start to satisfy the 90 s minimum", () => {
    const bar = (4 * 60_000) / 174;
    const outgoing = phraseGrid(174, "8A", {
      sections: [
        {
          type: "drop",
          startMs: Math.round(16 * bar),
          endMs: Math.round(80 * bar),
          startBar: 16,
          endBar: 80,
          confidence: 0.8,
          sectionEnergy: 0.9,
        },
      ],
    });
    const incoming = phraseGrid(174, "9A");
    incoming.durationMs = 120_000;
    incoming.analysis!.audioEndMs = 120_000;
    incoming.analysis!.sections = [
      {
        type: "intro",
        startMs: 0,
        endMs: 80_000,
        startBar: 0,
        endBar: 58,
        confidence: 0.8,
        sectionEnergy: 0.2,
      },
      {
        type: "drop",
        startMs: 100_000,
        endMs: 120_000,
        startBar: 72,
        endBar: 87,
        confidence: 0.8,
        sectionEnergy: 0.9,
      },
    ];
    const entries = buildEntries([outgoing, incoming]);
    expect(entries[1]!.sourceStartMs).toBeGreaterThan(40_000);
    expect(entries[1]!.sourceStartMs).toBeCloseTo(
      entries[0]!.transitionToNext!.parameters.mixInMs as number,
      0,
    );
  });

  it("preserves an explicit complementary shape on rebuild", () => {
    const a = phraseGrid(174, "8A");
    const b = phraseGrid(174, "9A");
    const first = buildEntries([a, b]);
    const prior = new Map([
      [
        a.id,
        {
          ...first[0]!,
          transitionToNext: {
            ...first[0]!.transitionToNext!,
            parameters: { ...first[0]!.transitionToNext!.parameters, phraseShape: "complementary" },
          },
        },
      ],
      [b.id, first[1]!],
    ]);
    const again = buildEntries([a, b], undefined, prior);
    expect(again[0]!.transitionToNext!.parameters.phraseShape).toBe("complementary");
  });

  it("uses the same mix-in and rates for a standalone proposal and a set-plan join", () => {
    const outgoing = phraseGrid(174, "8A", {
      sections: [
        {
          type: "drop",
          startMs: Math.round(16 * ((4 * 60_000) / 174)),
          endMs: Math.round(80 * ((4 * 60_000) / 174)),
          startBar: 16,
          endBar: 80,
          confidence: 0.8,
          sectionEnergy: 0.9,
        },
      ],
    });
    const incoming = phraseGrid(176, "9A");
    const chosen = chooseTransition(outgoing, incoming);
    const planned = planTransition(
      {
        track: {
          id: outgoing.id,
          filePath: "out.wav",
          fileFingerprint: "out",
          artist: "A",
          title: "Out",
          album: null,
          durationMs: outgoing.durationMs,
          sampleRateHz: 44100,
          channels: 2,
          bpm: outgoing.bpm,
          bpmSource: "manual",
          musicalKey: "Am",
          camelotKey: outgoing.camelotKey,
          keySource: "manual",
          energy: 6,
          rating: 4,
          subgenres: [],
          moods: [],
          tags: [],
          notes: null,
          analysisStatus: "complete",
          fileMissing: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        analysis: {
          trackId: outgoing.id,
          analyzerName: "dnb-crate-dsp",
          analyzerVersion: "3.2.0",
          bpm: 174,
          bpmConfidence: 0.9,
          bpmRaw: 174,
          beatTimesMs: outgoing.analysis!.downbeatTimesMs,
          downbeatTimesMs: outgoing.analysis!.downbeatTimesMs,
          gridRejected: false,
          gridRejectionReason: null,
          musicalKey: "Am",
          keyConfidence: 0.8,
          keyMode: "minor",
          camelotKey: "8A",
          tempoStability: 0.8,
          downbeatConfidence: 1,
          integratedLufs: null,
          truePeakDb: null,
          lowBandEnergy: null,
          midBandEnergy: null,
          highBandEnergy: null,
          waveformSummary: null,
          beatAnchorMs: null,
          descriptors: testSonicDescriptors({
            suggestedEnergy: 6,
            audioStartMs: 0,
            audioEndMs: outgoing.durationMs,
          }),
          engineRuntimeMs: 1,
          analyzedAt: new Date().toISOString(),
          suggestedCues: [],
          sections: outgoing.analysis!.sections,
        },
        cues: [],
      },
      {
        track: {
          id: incoming.id,
          filePath: "in.wav",
          fileFingerprint: "in",
          artist: "B",
          title: "In",
          album: null,
          durationMs: incoming.durationMs,
          sampleRateHz: 44100,
          channels: 2,
          bpm: incoming.bpm,
          bpmSource: "manual",
          musicalKey: "Em",
          camelotKey: incoming.camelotKey,
          keySource: "manual",
          energy: 6,
          rating: 4,
          subgenres: [],
          moods: [],
          tags: [],
          notes: null,
          analysisStatus: "complete",
          fileMissing: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        analysis: {
          trackId: incoming.id,
          analyzerName: "dnb-crate-dsp",
          analyzerVersion: "3.2.0",
          bpm: 176,
          bpmConfidence: 0.9,
          bpmRaw: 176,
          beatTimesMs: incoming.analysis!.downbeatTimesMs,
          downbeatTimesMs: incoming.analysis!.downbeatTimesMs,
          gridRejected: false,
          gridRejectionReason: null,
          musicalKey: "Em",
          keyConfidence: 0.8,
          keyMode: "minor",
          camelotKey: "9A",
          tempoStability: 0.8,
          downbeatConfidence: 1,
          integratedLufs: null,
          truePeakDb: null,
          lowBandEnergy: null,
          midBandEnergy: null,
          highBandEnergy: null,
          waveformSummary: null,
          beatAnchorMs: null,
          descriptors: testSonicDescriptors({
            suggestedEnergy: 6,
            audioStartMs: 0,
            audioEndMs: incoming.durationMs,
          }),
          engineRuntimeMs: 1,
          analyzedAt: new Date().toISOString(),
          suggestedCues: [],
          sections: incoming.analysis!.sections,
        },
        cues: [],
      },
      { outgoingTrackId: outgoing.id, incomingTrackId: incoming.id, preferredType: "phrase_mix" },
    );
    const proposal = planned.proposals[0]!;
    expect(proposal.incomingCuePositionMs).toBe(chosen.window!.mixInMs);
    expect(proposal.outgoingPlaybackRate).toBeCloseTo(chosen.outgoingRate, 8);
    expect(proposal.incomingPlaybackRate).toBeCloseTo(chosen.incomingRate, 8);
  });
});

describe("analyzed cue provenance", () => {
  it("treats analyzer cues as reasons, not blockers, and never mixes out before the drop", () => {
    const outgoing = {
      track: {
        id: "out",
        filePath: "out.wav",
        fileFingerprint: "out",
        artist: "A",
        title: "Out",
        album: null,
        durationMs: 180_000,
        sampleRateHz: 44100,
        channels: 2,
        bpm: 174,
        bpmSource: "manual" as const,
        musicalKey: "Fm",
        camelotKey: "4A",
        keySource: "manual" as const,
        energy: 5,
        rating: 4,
        subgenres: [],
        moods: [],
        tags: [],
        notes: null,
        analysisStatus: "complete" as const,
        fileMissing: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      analysis: {
        trackId: "out",
        analyzerName: "dnb-crate-dsp",
        analyzerVersion: "2.1.0",
        bpm: 174,
        bpmConfidence: 0.8,
        bpmRaw: 174,
        beatTimesMs: [0, 345, 689],
        downbeatTimesMs: [0, 1379],
        gridRejected: false,
        gridRejectionReason: null,
        musicalKey: "Fm",
        keyConfidence: 0.7,
        keyMode: "minor" as const,
        camelotKey: "4A",
        tempoStability: 0.8,
        downbeatConfidence: 0.7,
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
        sections: [
          {
            type: "intro" as const,
            startMs: 0,
            endMs: 20_000,
            startBar: 0,
            endBar: 8,
            confidence: 0.6,
            sectionEnergy: 0.4,
          },
          {
            type: "drop" as const,
            startMs: 20_000,
            endMs: 80_000,
            startBar: 8,
            endBar: 32,
            confidence: 0.8,
            sectionEnergy: 0.9,
          },
          {
            type: "outro" as const,
            startMs: 140_000,
            endMs: 180_000,
            startBar: 56,
            endBar: 72,
            confidence: 0.62,
            sectionEnergy: 0.3,
          },
        ],
      },
      cues: [
        {
          id: "c1",
          trackId: "out",
          type: "outro_start" as const,
          positionMs: 140_000,
          beatIndex: null,
          barIndex: 56,
          confidence: 0.62,
          source: "analyzed" as const,
          label: null,
        },
      ],
    };
    const incoming = {
      ...outgoing,
      track: { ...outgoing.track, id: "in", title: "In", fileFingerprint: "in" },
      analysis: {
        ...outgoing.analysis,
        trackId: "in",
        sections: [
          {
            type: "intro" as const,
            startMs: 0,
            endMs: 16_000,
            startBar: 0,
            endBar: 8,
            confidence: 0.55,
            sectionEnergy: 0.3,
          },
          {
            type: "drop" as const,
            startMs: 16_000,
            endMs: 80_000,
            startBar: 8,
            endBar: 32,
            confidence: 0.8,
            sectionEnergy: 0.9,
          },
        ],
      },
      cues: [
        {
          id: "c2",
          trackId: "in",
          type: "intro_start" as const,
          positionMs: 0,
          beatIndex: null,
          barIndex: 0,
          confidence: 0.55,
          source: "analyzed" as const,
          label: null,
        },
      ],
    };
    const planned = planTransition(outgoing, incoming, {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      preferredType: "phrase_mix",
    });
    const proposal = planned.proposals[0]!;
    expect(proposal.feasible).toBe(true);
    expect(proposal.blockers).toHaveLength(0);
    expect(proposal.reasons.some((reason) => /analyzer-derived/i.test(reason))).toBe(true);
    expect(proposal.outgoingSourceEndMs).toBeGreaterThanOrEqual(80_000);
  });

  it("does not add a reason when the outro cue is manual", () => {
    const base = {
      track: {
        id: "out",
        filePath: "out.wav",
        fileFingerprint: "out",
        artist: "A",
        title: "Out",
        album: null,
        durationMs: 180_000,
        sampleRateHz: 44100,
        channels: 2,
        bpm: 174,
        bpmSource: "manual" as const,
        musicalKey: "Fm",
        camelotKey: "4A",
        keySource: "manual" as const,
        energy: 5,
        rating: 4,
        subgenres: [],
        moods: [],
        tags: [],
        notes: null,
        analysisStatus: "complete" as const,
        fileMissing: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      analysis: null,
      cues: [
        {
          id: "manual-outro",
          trackId: "out",
          type: "outro_start" as const,
          positionMs: 150_000,
          beatIndex: null,
          barIndex: null,
          confidence: 1,
          source: "manual" as const,
          label: null,
        },
      ],
    };
    const incoming = {
      ...base,
      track: { ...base.track, id: "in", title: "In", fileFingerprint: "in" },
      cues: [],
    };
    const planned = planTransition(base, incoming, {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      preferredType: "crossfade",
    });
    const proposal = planned.proposals.find((item) => item.type === "crossfade")!;
    expect(proposal.reasons.some((reason) => /analyzer-derived/i.test(reason))).toBe(false);
  });
});

describe("transition tempo validation", () => {
  function bundle(id: string, bpm: number) {
    return {
      track: {
        id,
        filePath: `${id}.wav`,
        fileFingerprint: id,
        artist: "A",
        title: id,
        album: null,
        durationMs: 180_000,
        sampleRateHz: 44100,
        channels: 2,
        bpm,
        bpmSource: "manual" as const,
        musicalKey: "Fm",
        camelotKey: "4A",
        keySource: "manual" as const,
        energy: 5,
        rating: 4,
        subgenres: [],
        moods: [],
        tags: [],
        notes: null,
        analysisStatus: "complete" as const,
        fileMissing: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      analysis: {
        trackId: id,
        analyzerName: "dnb-crate-dsp",
        analyzerVersion: "3.3.0",
        bpm,
        bpmConfidence: 0.9,
        bpmRaw: bpm,
        beatTimesMs: [0, 345, 689],
        downbeatTimesMs: [0, 1379],
        gridRejected: false,
        gridRejectionReason: null,
        musicalKey: "Fm",
        keyConfidence: 0.7,
        keyMode: "minor" as const,
        camelotKey: "4A",
        tempoStability: 0.8,
        downbeatConfidence: 0.7,
        integratedLufs: null,
        truePeakDb: null,
        lowBandEnergy: null,
        midBandEnergy: null,
        highBandEnergy: null,
        waveformSummary: null,
        beatAnchorMs: null,
        descriptors: testSonicDescriptors({ audioStartMs: 0, audioEndMs: 180_000 }),
        engineRuntimeMs: 1,
        analyzedAt: new Date().toISOString(),
        suggestedCues: [],
        sections: [],
      },
      cues: [],
    };
  }

  it("honors an explicit 8-bar request instead of returning 16 bars", () => {
    const planned = planTransition(bundle("out", 174), bundle("in", 174), {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      preferredType: "phrase_mix",
      barCount: 8,
    });
    const proposal = planned.proposals.find((item) => item.type === "phrase_mix")!;
    expect(proposal.barCount).toBe(8);
  });

  it("rejects individually valid rates that leave the decks on different tempos", () => {
    // 1.02 vs 0.98 on two 174 BPM grids: each rate is inside ±3%, but the
    // outputs sit at ~177.5 vs ~170.5 BPM.
    const result = validateTransition(bundle("out", 174), bundle("in", 174), {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      type: "phrase_mix",
      outgoingPlaybackRate: 1.02,
      incomingPlaybackRate: 0.98,
    });
    expect(result.valid).toBe(false);
    expect(result.feasible).toBe(false);
    expect(result.errors.some((error) => error.code === "TEMPO_MISMATCH")).toBe(true);
  });

  it("accepts consistent planned rates without explicit overrides", () => {
    const result = validateTransition(bundle("out", 174), bundle("in", 176), {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      type: "phrase_mix",
    });
    expect(result.errors).toHaveLength(0);
    expect(result.valid).toBe(true);
    expect(result.feasible).toBe(true);
  });
});

describe("transition proposals share the planner's structural eligibility (F6)", () => {
  // The drop sits at bar 8 (16 s) so the shared chooser plans an 8-bar
  // drop-anchored window: the outgoing's overlap starts at its quiet outro
  // (140 s → grid bar 102) and the incoming's at bar 0.
  const overlapBar = Math.round(140_000 / ((4 * 60_000) / 174));

  function grooveBundle(
    id: string,
    barSeries: Array<number | null>,
    overrides: { gridRejected?: boolean; bpmConfidence?: number } = {},
  ) {
    return {
      track: {
        id,
        filePath: `${id}.wav`,
        fileFingerprint: id,
        artist: "A",
        title: id,
        album: null,
        durationMs: 180_000,
        sampleRateHz: 44100,
        channels: 2,
        bpm: 174,
        bpmSource: "manual" as const,
        musicalKey: "Fm",
        camelotKey: "4A",
        keySource: "manual" as const,
        energy: 5,
        rating: 4,
        subgenres: [],
        moods: [],
        tags: [],
        notes: null,
        analysisStatus: "complete" as const,
        fileMissing: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      analysis: {
        trackId: id,
        analyzerName: "dnb-crate-dsp",
        analyzerVersion: "3.12.0",
        bpm: 174,
        bpmConfidence: overrides.bpmConfidence ?? 0.9,
        bpmRaw: 174,
        beatTimesMs: Array.from({ length: Math.floor(180_000 / 345) }, (_, i) => i * 345),
        downbeatTimesMs: Array.from({ length: 145 }, (_, i) => i * ((4 * 60_000) / 174)),
        gridRejected: overrides.gridRejected ?? false,
        gridRejectionReason: overrides.gridRejected ? "low confidence" : null,
        musicalKey: "Fm",
        keyConfidence: 0.7,
        keyMode: "minor" as const,
        camelotKey: "4A",
        tempoStability: 0.8,
        downbeatConfidence: 0.7,
        integratedLufs: null,
        truePeakDb: null,
        lowBandEnergy: null,
        midBandEnergy: null,
        highBandEnergy: null,
        waveformSummary: null,
        beatAnchorMs: null,
        descriptors: {
          ...testSonicDescriptors({ audioStartMs: 0, audioEndMs: 180_000 }),
          bars: {
            rms: Array.from({ length: 131 }, () => 0.6),
            syncopation: barSeries,
          },
        },
        engineRuntimeMs: 1,
        analyzedAt: new Date().toISOString(),
        suggestedCues: [],
        sections: [
          {
            type: "intro" as const,
            startMs: 0,
            endMs: 16_000,
            startBar: 0,
            endBar: 8,
            confidence: 0.6,
            sectionEnergy: 0.4,
          },
          {
            type: "drop" as const,
            startMs: 16_000,
            endMs: 80_000,
            startBar: 8,
            endBar: 32,
            confidence: 0.8,
            sectionEnergy: 0.9,
          },
          {
            type: "outro" as const,
            startMs: 140_000,
            endMs: 180_000,
            startBar: 56,
            endBar: 72,
            confidence: 0.62,
            sectionEnergy: 0.3,
          },
        ],
      },
      cues: [],
    };
  }

  function series(from: number, to: number, high = 0.9, low = 0.2): Array<number | null> {
    return Array.from({ length: 131 }, (_, bar) => (bar >= from && bar <= to ? high : low));
  }

  const flat = series(0, 130, 0.2, 0.2);

  it("marks aligned proposals infeasible when the shared chooser crossfades the pair", () => {
    // Conflict inside the actual overlap (outgoing bars from its mix-out at
    // 140 s): the set planner crossfades this pair, so the standalone
    // proposer must not return the requested template as feasible.
    const outgoing = grooveBundle("out", series(overlapBar, overlapBar + 15));
    const incoming = grooveBundle("in", flat);
    const planned = planTransition(outgoing, incoming, {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      preferredType: "any",
    });
    const phrase = planned.proposals.find((item) => item.type === "phrase_mix")!;
    expect(phrase.feasible).toBe(false);
    expect(phrase.blockers.some((blocker) => /groove-syncopation-conflict/.test(blocker))).toBe(
      true,
    );
    const swap = planned.proposals.find((item) => item.type === "bass_swap")!;
    expect(swap.feasible).toBe(false);
    const crossfade = planned.proposals.find((item) => item.type === "crossfade")!;
    expect(crossfade.feasible).toBe(true);
  });

  it("keeps the shared rejection out of proposals whose conflict is not in the overlap", () => {
    const outgoing = grooveBundle("out", series(overlapBar - 16, overlapBar - 1));
    const incoming = grooveBundle("in", flat);
    const planned = planTransition(outgoing, incoming, {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      preferredType: "phrase_mix",
    });
    const phrase = planned.proposals.find((item) => item.type === "phrase_mix")!;
    expect(phrase.feasible).toBe(true);
    expect(phrase.blockers).toHaveLength(0);
  });

  it("validates an aligned request against the same structural eligibility", () => {
    const outgoing = grooveBundle("out", series(overlapBar, overlapBar + 15));
    const incoming = grooveBundle("in", flat);
    const result = validateTransition(outgoing, incoming, {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      type: "phrase_mix",
    });
    expect(result.valid).toBe(false);
    expect(result.feasible).toBe(false);
    expect(result.errors.some((error) => /groove-syncopation-conflict/.test(error.message))).toBe(
      true,
    );
  });

  it("keeps aligned proposals feasible when the local evidence is sparse", () => {
    // Per-bar series exist but the outgoing's overlap window is drum-sparse:
    // the gate abstains, so the proposal stays eligible.
    const sparse = Array.from({ length: 131 }, (_, bar) =>
      bar >= overlapBar && bar <= overlapBar + 15 ? null : 0.2,
    );
    const outgoing = grooveBundle("out", sparse);
    const incoming = grooveBundle("in", flat);
    const planned = planTransition(outgoing, incoming, {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      preferredType: "phrase_mix",
    });
    const phrase = planned.proposals.find((item) => item.type === "phrase_mix")!;
    expect(phrase.feasible).toBe(true);
  });

  it("treats grid rejection as an explicit override, not a structural bypass", () => {
    const outgoing = grooveBundle("out", series(overlapBar, overlapBar + 15), {
      gridRejected: true,
    });
    const incoming = grooveBundle("in", flat);
    const strict = validateTransition(outgoing, incoming, {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      type: "phrase_mix",
    });
    expect(strict.valid).toBe(false);
    expect(
      strict.errors.some((error) =>
        /grid is missing, rejected, or low-confidence/.test(error.message),
      ),
    ).toBe(true);
    // With the explicit low-confidence override the aligned template is
    // judged on its own merits; the structural conflict still applies.
    const overridden = validateTransition(outgoing, incoming, {
      outgoingTrackId: "out",
      incomingTrackId: "in",
      type: "phrase_mix",
      allowLowConfidence: true,
    });
    expect(
      overridden.errors.some((error) => /groove-syncopation-conflict/.test(error.message)),
    ).toBe(true);
  });
});

describe("applyTransition and silence windows", () => {
  it("applies a phrase-length proposal without collapsing the outgoing start", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "LongOut",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 5,
      durationMs: 240_000,
    });
    const b = seedTrack(catalog, {
      title: "LongIn",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
      durationMs: 240_000,
    });
    const c = seedTrack(catalog, {
      title: "LongLast",
      artist: "C",
      bpm: 174,
      camelot: "1A",
      energy: 5,
      durationMs: 240_000,
    });
    const created = createPlan(catalog, {
      name: "Apply",
      targetDurationMs: 600_000,
      requiredTrackIds: [a, b, c],
      startTrackId: a,
      endTrackId: c,
      seed: 1,
    });
    const outgoingStart = created.plan.entries[0]!.sourceStartMs;
    const middleEnd = created.plan.entries[1]!.sourceEndMs;
    const planned = catalog.service.planTransition({
      outgoingTrackId: a,
      incomingTrackId: b,
      preferredType: "phrase_mix",
    });
    const proposal = planned.proposals.find((item) => item.type === "phrase_mix")!;
    expect(proposal.outgoingSourceEndMs - proposal.outgoingSourceStartMs).toBeLessThan(90_000);
    const updated = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      applyTransition: {
        entryId: created.plan.entries[0]!.id,
        type: proposal.type,
        durationMs: proposal.durationMs,
        outgoingPlaybackRate: proposal.outgoingPlaybackRate,
        incomingPlaybackRate: proposal.incomingPlaybackRate,
        outgoingSourceStartMs: proposal.outgoingSourceStartMs,
        outgoingSourceEndMs: proposal.outgoingSourceEndMs,
        incomingSourceStartMs: proposal.incomingSourceStartMs,
        incomingSourceEndMs: proposal.incomingSourceEndMs,
      },
    });
    expect(updated.plan.entries[0]!.sourceStartMs).toBe(outgoingStart);
    expect(updated.plan.entries[0]!.sourceEndMs).toBe(proposal.outgoingSourceEndMs);
    expect(updated.plan.entries[1]!.sourceEndMs).toBe(middleEnd);
    expect(
      updated.plan.entries[0]!.sourceEndMs - updated.plan.entries[0]!.sourceStartMs,
    ).toBeGreaterThanOrEqual(90_000);
  });

  it("warns WINDOW_IN_SILENCE when the source end sits in digital silence", () => {
    const now = new Date().toISOString();
    const track: Track = {
      id: "t1",
      filePath: "t1.wav",
      fileFingerprint: "t1",
      artist: "A",
      title: "Silent End",
      album: null,
      durationMs: 264_840,
      sampleRateHz: 44100,
      channels: 2,
      bpm: 174,
      bpmSource: "manual",
      musicalKey: "Fm",
      camelotKey: "4A",
      keySource: "manual",
      energy: 7,
      rating: 4,
      subgenres: [],
      moods: [],
      tags: [],
      notes: null,
      analysisStatus: "complete",
      fileMissing: false,
      createdAt: now,
      updatedAt: now,
    };
    const plan: SetPlanV1 = {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      name: "silence",
      targetDurationMs: 180_000,
      targetBpm: 174,
      requestedArc: [
        { atFraction: 0, targetEnergy: 5 },
        { atFraction: 1, targetEnergy: 5 },
      ],
      entries: [
        {
          id: "e1",
          trackId: track.id,
          order: 0,
          sourceStartMs: 0,
          sourceEndMs: 264_840,
          timelineStartMs: 0,
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: null,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    const result = validateSetPlan(plan, new Map([[track.id, track]]), {
      audioEndMsByTrackId: new Map([[track.id, 242_800]]),
    });
    expect(result.warnings.some((issue) => issue.code === "WINDOW_IN_SILENCE")).toBe(true);
  });
});

describe("descriptor filters and mood presets", () => {
  it("hard-filters the pool by descriptor energy", () => {
    const catalog = runtime();
    const low = seedTrack(catalog, {
      title: "Low",
      artist: "A",
      bpm: 174,
      camelot: "8A",
      energy: 5,
    });
    const high = seedTrack(catalog, {
      title: "High",
      artist: "B",
      bpm: 174,
      camelot: "9A",
      energy: 5,
    });
    stubDescriptors(catalog, low, { energy: 0.4 });
    stubDescriptors(catalog, high, { energy: 0.85 });
    const created = createPlan(catalog, {
      name: "Peak only",
      targetDurationMs: 300_000,
      descriptors: { energy: { min: 0.7 } },
      seed: 1,
    });
    const ids = created.plan.entries.map((entry) => entry.trackId);
    expect(ids).toContain(high);
    expect(ids).not.toContain(low);
    expect(
      created.explanation.rejected.some((row) => row.reason === "DESCRIPTOR_OUT_OF_RANGE"),
    ).toBe(true);
  });

  it("scores mood presets when manual moods are empty and ignores them when set", () => {
    const catalog = runtime();
    const liquid = seedTrack(catalog, {
      title: "Liquid Bed",
      artist: "A",
      bpm: 174,
      camelot: "8A",
      energy: 5,
      moods: [],
    });
    const peak = seedTrack(catalog, {
      title: "Peak Bed",
      artist: "B",
      bpm: 174,
      camelot: "9A",
      energy: 5,
      moods: [],
    });
    stubDescriptors(catalog, liquid, { energy: 0.5, melodicness: 0.7, danceability: 0.65 });
    stubDescriptors(catalog, peak, { energy: 0.85, melodicness: 0.2, danceability: 0.8 });
    const created = createPlan(catalog, {
      name: "Preset liquid",
      targetDurationMs: 180_000,
      startTrackId: liquid,
      preferredMoods: ["liquid"],
      seed: 1,
    });
    expect(created.explanation.selected[0]?.score.reasons).toContain("MOOD_PRESET");

    const manual = seedTrack(catalog, {
      title: "Manual Peak",
      artist: "C",
      bpm: 174,
      camelot: "10A",
      energy: 5,
      moods: ["liquid"],
    });
    stubDescriptors(catalog, manual, { energy: 0.85, melodicness: 0.1 });
    const withManual = createPlan(catalog, {
      name: "Manual wins",
      targetDurationMs: 180_000,
      startTrackId: manual,
      preferredMoods: ["liquid"],
      seed: 1,
    });
    expect(withManual.explanation.selected[0]?.score.reasons).toContain("MOOD_MATCH");
    expect(withManual.explanation.selected[0]?.score.reasons).not.toContain("MOOD_PRESET");
  });

  it("uses descriptor energy for arc validation", () => {
    const catalog = runtime();
    const id = seedTrack(catalog, {
      title: "Arc",
      artist: "A",
      bpm: 174,
      camelot: "8A",
      energy: null,
    });
    stubDescriptors(catalog, id, { energy: 0.8 });
    const created = createPlan(catalog, {
      name: "Arc energy",
      targetDurationMs: 150_000,
      startTrackId: id,
      requestedArc: [
        { atFraction: 0, targetEnergy: 8 },
        { atFraction: 1, targetEnergy: 8 },
      ],
      seed: 1,
    });
    expect(created.validation.diagnostics.energyByEntry[0]?.actualEnergy).toBe(8);
  });

  it("never co-selects the same recording_key", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Copy A",
      artist: "A",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "Copy B",
      artist: "A",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    catalog.db
      .prepare("UPDATE tracks SET recording_key = ? WHERE id IN (?, ?)")
      .run("mbid:same-recording", a, b);
    const created = createPlan(catalog, {
      name: "Dedupe",
      targetDurationMs: 400_000,
      seed: 1,
    });
    const ids = created.plan.entries.map((entry) => entry.trackId);
    expect(ids.includes(a) && ids.includes(b)).toBe(false);
    expect(created.explanation.rejected.some((row) => row.reason === "DUPLICATE_RECORDING")).toBe(
      true,
    );
  });

  it("treats Chase & Status and Chase And Status as one artist for spacing", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "One",
      artist: "Chase & Status",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "Two",
      artist: "Chase And Status",
      bpm: 174,
      camelot: "9A",
      energy: 7,
    });
    const created = createPlan(catalog, {
      name: "Spacing",
      targetDurationMs: 300_000,
      startTrackId: a,
      endTrackId: b,
      artistRepeatSpacing: 1,
      seed: 1,
    });
    expect(created.validation.warnings.some((issue) => issue.code === "ARTIST_REPEAT")).toBe(true);
  });

  it("excludes IDM via genre filters", () => {
    const catalog = runtime();
    const keep = seedTrack(catalog, {
      title: "Keep",
      artist: "A",
      bpm: 174,
      camelot: "8A",
      energy: 6,
      genres: ["drum and bass"],
    });
    const drop = seedTrack(catalog, {
      title: "Drop",
      artist: "B",
      bpm: 174,
      camelot: "9A",
      energy: 6,
      genres: ["idm"],
    });
    const created = createPlan(catalog, {
      name: "No IDM",
      targetDurationMs: 300_000,
      genres: { exclude: ["idm"] },
      seed: 1,
    });
    const ids = created.plan.entries.map((entry) => entry.trackId);
    expect(ids).toContain(keep);
    expect(ids).not.toContain(drop);
    expect(created.explanation.rejected.some((row) => row.reason === "GENRE_EXCLUDED")).toBe(true);
  });

  it("lets bpmHint satisfy BPM filters and keeps the join as crossfade", () => {
    const catalog = runtime();
    const grid = seedTrack(catalog, {
      title: "Grid",
      artist: "A",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    const hint = seedTrack(catalog, {
      title: "Hint",
      artist: "B",
      bpm: null,
      camelot: "9A",
      energy: 6,
    });
    stubDescriptors(
      catalog,
      hint,
      { energy: 0.6 },
      {
        gridRejected: true,
        bpm: null,
        bpmRaw: 174,
        bpmConfidence: 0.55,
      },
    );
    const created = createPlan(catalog, {
      name: "Hint pool",
      targetDurationMs: 300_000,
      bpmMin: 170,
      bpmMax: 180,
      startTrackId: grid,
      endTrackId: hint,
      seed: 1,
    });
    expect(created.plan.entries.some((entry) => entry.trackId === hint)).toBe(true);
    const hintScore = created.explanation.selected.find((row) => row.trackId === hint);
    expect(hintScore?.score.reasons).toContain("BPM_HINT_ONLY");
    const join = created.plan.entries[0]?.transitionToNext;
    expect(join?.type).toBe("crossfade");
  });

  it("prefers the closer LUFS neighbour when the rest is equal", () => {
    const catalog = runtime();
    const start = seedTrack(catalog, {
      id: "11111111-1111-4111-8111-111111111111",
      title: "Src",
      artist: "A",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    const close = seedTrack(catalog, {
      id: "22222222-2222-4222-8222-222222222222",
      title: "Close",
      artist: "B",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    const far = seedTrack(catalog, {
      id: "33333333-3333-4333-8333-333333333333",
      title: "Far",
      artist: "C",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    stubDescriptors(catalog, start, { energy: 0.7 }, { integratedLufs: -8 });
    stubDescriptors(catalog, close, { energy: 0.7 }, { integratedLufs: -7 });
    stubDescriptors(catalog, far, { energy: 0.7 }, { integratedLufs: -13 });
    const created = createPlan(catalog, {
      name: "Level",
      targetDurationMs: 300_000,
      startTrackId: start,
      seed: 1,
      explorationWeight: 0,
    });
    const second = created.plan.entries[1]?.trackId;
    expect(second).toBe(close);
    expect(
      created.explanation.selected.some(
        (row) => row.score.components.joinLevel !== 0 || row.trackId === close,
      ),
    ).toBe(true);
  });

  it("ranks and plans from the selected structure engine", () => {
    const catalog = runtime();
    const start = seedTrack(catalog, {
      id: "44444444-4444-4444-8444-444444444444",
      title: "Src",
      artist: "A",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    const other = seedTrack(catalog, {
      id: "55555555-5555-4555-8555-555555555555",
      title: "Other",
      artist: "C",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    const match = seedTrack(catalog, {
      id: "66666666-6666-4666-8666-666666666666",
      title: "Match",
      artist: "B",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    const section = (
      type: TrackSection["type"],
      startMs: number,
      endMs: number,
      startBar = 0,
      endBar = 0,
    ): TrackSection => ({
      type,
      startMs,
      endMs,
      startBar,
      endBar,
      confidence: 0.8,
      sectionEnergy: 0.4,
    });
    const upsert = (trackId: string, engine: string, sections: TrackSection[]) => {
      catalog.analyses.upsert({
        trackId,
        analyzerName: engine,
        analyzerVersion: "3.0.0",
        bpm: 174,
        bpmConfidence: 0.8,
        bpmRaw: 174,
        referenceBpm: null,
        beatTimesMs: [],
        downbeatTimesMs: [],
        gridRejected: false,
        gridRejectionReason: null,
        gridSource: "analyzed",
        musicalKey: "xmin",
        keyConfidence: 0.8,
        keyMode: "minor",
        camelotKey: "8A",
        tempoStability: null,
        downbeatConfidence: null,
        integratedLufs: null,
        truePeakDb: null,
        lowBandEnergy: null,
        midBandEnergy: null,
        highBandEnergy: null,
        waveformSummary: null,
        beatAnchorMs: null,
        descriptors: testSonicDescriptors({ energy: 0.6 }),
        engineRuntimeMs: 1,
        analyzedAt: new Date().toISOString(),
        suggestedCues: [],
        sections,
      });
    };
    upsert(start, DSP_ANALYZER_NAME, [
      section("intro", 0, 2_000),
      section("drop", 40_000, 60_000),
      section("outro", 146_000, 148_000),
    ]);
    upsert(start, "legacy-structure", [
      section("intro", 0, 4_000),
      section("drop", 80_000, 100_000),
      section("outro", 146_000, 150_000),
    ]);
    upsert(match, DSP_ANALYZER_NAME, [
      section("intro", 0, 8_000, 0, 16),
      section("drop", 4_000, 20_000, 8, 40),
    ]);
    upsert(match, "legacy-structure", [
      section("intro", 0, 4_000, 0, 8),
      section("drop", 8_000, 24_000, 16, 48),
    ]);
    upsert(other, DSP_ANALYZER_NAME, [
      section("intro", 0, 8_000, 0, 16),
      section("drop", 4_000, 20_000, 8, 40),
    ]);
    catalog.service.selectTrackEvidence({
      trackId: start,
      rhythmEngine: DSP_ANALYZER_NAME,
      structureEngine: "legacy-structure",
      reason: "test",
    });
    catalog.service.selectTrackEvidence({
      trackId: match,
      rhythmEngine: DSP_ANALYZER_NAME,
      structureEngine: "legacy-structure",
      reason: "test",
    });
    const ranked = catalog.service.findCompatibleTracks({ sourceTrackId: start });
    expect(ranked.candidates[0]?.track.id).toBe(match);
    expect(ranked.candidates[0]?.score.components.structure).toBeGreaterThan(
      ranked.candidates.find((row) => row.track.id === other)?.score.components.structure ?? 0,
    );
    expect(
      catalog.service.getTrackAnalysis(match).sections.find((row) => row.type === "drop")?.startMs,
    ).toBe(8_000);
    expect(
      catalog.service.getTrackAnalysis(start).sections.find((row) => row.type === "outro"),
    ).toMatchObject({ startMs: 146_000, endMs: 150_000 });
    const planned = catalog.service.planTransition({
      outgoingTrackId: start,
      incomingTrackId: match,
    });
    expect(planned.proposals.length).toBeGreaterThan(0);
    expect(catalog.service.getTrackAnalysis(start).bpm).toBe(174);
  });

  it("does not write an analyzed key below the confidence gate", () => {
    const catalog = runtime();
    const id = crypto.randomUUID();
    catalog.repository.upsertFromScan({
      id,
      filePath: path.join("C:", "virtual", "gated.wav"),
      fileFingerprint: "gated",
      artist: "X",
      title: "Gated",
      album: null,
      durationMs: 150_000,
      sampleRateHz: 44100,
      channels: 2,
      bpm: null,
      bpmSource: null,
      musicalKey: null,
      camelotKey: null,
      keySource: null,
    });
    catalog.repository.applyAnalyzedMetadata(id, {
      bpm: 174,
      musicalKey: "Cm",
      keyConfidence: 0.05,
      gridRejected: false,
    });
    expect(catalog.repository.findById(id)?.musicalKey).toBeNull();
    catalog.repository.applyAnalyzedMetadata(id, {
      bpm: 174,
      musicalKey: "Cm",
      keyConfidence: 0.8,
      gridRejected: false,
    });
    expect(catalog.repository.findById(id)?.musicalKey).toBe("Cm");
    expect(catalog.repository.findById(id)?.keySource).toBe("analyzed");
  });

  it("reports harmonicCoverage for keyed joins", () => {
    const catalog = runtime();
    const start = seedTrack(catalog, {
      title: "A",
      artist: "X",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    const next = seedTrack(catalog, {
      title: "B",
      artist: "Y",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    stubDescriptors(catalog, start, { energy: 0.7 });
    stubDescriptors(catalog, next, { energy: 0.7 });
    const created = createPlan(catalog, {
      name: "Coverage",
      targetDurationMs: 300_000,
      startTrackId: start,
      endTrackId: next,
      seed: 1,
    });
    expect(created.explanation.harmonicCoverage?.totalJoins).toBeGreaterThanOrEqual(1);
    expect(created.explanation.harmonicCoverage?.knownJoins).toBeGreaterThanOrEqual(1);
  });

  it("relaxes descriptor filters from the original brief, not cumulatively", () => {
    const original = { energy: { min: 0.92, max: 1 } };
    const step1 = relaxDescriptorFilters(original, 1);
    const step2 = relaxDescriptorFilters(original, 2);
    const step3 = relaxDescriptorFilters(original, 3);
    expect(step1?.energy?.min).toBeCloseTo(0.84, 5);
    expect(step2?.energy?.min).toBeCloseTo(0.76, 5);
    expect(step3?.energy?.min).toBeCloseTo(0.68, 5);
    expect(step3?.energy?.max).toBeCloseTo(1.24, 5);
    const wronglyCumulative = relaxDescriptorFilters(step2, 3);
    expect(wronglyCumulative?.energy?.min).toBeLessThan(step3!.energy!.min! - 1e-9);
  });

  it("does not promote praised pairs on a fresh plan", () => {
    const catalog = runtime();
    const start = seedTrack(catalog, {
      title: "FeedbackStart",
      artist: "A",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    const liked = seedTrack(catalog, {
      title: "LikedNext",
      artist: "B",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    seedTrack(catalog, {
      title: "OtherNext",
      artist: "C",
      bpm: 174,
      camelot: "8A",
      energy: 6,
    });
    catalog.service.rateTransition({
      outgoingTrackId: start,
      incomingTrackId: liked,
      type: "phrase_mix",
      overall: 1,
    });
    const fresh = createPlan(catalog, {
      name: "Fresh feedback",
      targetDurationMs: 280_000,
      startTrackId: start,
      requiredTrackIds: [liked],
      seed: 1,
    });
    expect(fresh.explanation.selected.every((entry) => entry.score.components.feedback <= 0)).toBe(
      true,
    );
  });

  it("drops a non-required tail when the hour overshoots and refuses an overshoot extra", () => {
    const catalog = runtime();
    for (let i = 0; i < 16; i += 1) {
      const id = seedTrack(catalog, {
        title: `Long ${i}`,
        artist: `Artist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 6,
        durationMs: 280_000,
      });
      stubDescriptors(catalog, id, { energy: 0.7 });
    }
    const oversize = createPlan(catalog, {
      name: "Oversize drop",
      targetDurationMs: 650_000,
      seed: 1,
    });
    const oversizeMs = oversize.plan.entries.reduce(
      (max, entry) =>
        Math.max(max, entry.timelineStartMs + (entry.sourceEndMs - entry.sourceStartMs)),
      0,
    );
    expect(oversizeMs).toBeLessThanOrEqual(650_000 + 90_000);
    expect(oversize.plan.entries.length).toBeLessThanOrEqual(2);

    const shortCatalog = runtime();
    const start = seedTrack(shortCatalog, {
      title: "ShortStart",
      artist: "S",
      bpm: 174,
      camelot: "8A",
      energy: 6,
      durationMs: 150_000,
    });
    const ending = seedTrack(shortCatalog, {
      title: "ShortEnd",
      artist: "E",
      bpm: 174,
      camelot: "8A",
      energy: 6,
      durationMs: 150_000,
    });
    stubDescriptors(shortCatalog, start, { energy: 0.7 });
    stubDescriptors(shortCatalog, ending, { energy: 0.7 });
    for (let i = 0; i < 14; i += 1) {
      const id = seedTrack(shortCatalog, {
        title: `Fat ${i}`,
        artist: `Fat ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 6,
        durationMs: 400_000,
      });
      stubDescriptors(shortCatalog, id, { energy: 0.7 });
    }
    const refused = createPlan(shortCatalog, {
      name: "Refuse fat extra",
      targetDurationMs: 320_000,
      startTrackId: start,
      endTrackId: ending,
      seed: 1,
    });
    expect(refused.plan.entries.map((entry) => entry.trackId)).toEqual([start, ending]);
    expect(refused.partial).toBe(false);
  });

  it("keeps Peak and Liquid example briefs deterministic on a fixed fixture", () => {
    const peakBrief = JSON.parse(
      readFileSync(path.join(process.cwd(), "docs/examples/peak-hour.example.brief.json"), "utf8"),
    ) as CreateSetPlanInput;
    const liquidBrief = JSON.parse(
      readFileSync(
        path.join(process.cwd(), "docs/examples/liquid-hour.example.brief.json"),
        "utf8",
      ),
    ) as CreateSetPlanInput;
    const catalog = runtime();
    for (let i = 0; i < 48; i += 1) {
      const id = seedTrack(catalog, {
        title: `Fixture ${i}`,
        artist: `Act ${i % 12}`,
        bpm: 174,
        camelot: `${(i % 12) + 1}A`,
        energy: 4 + (i % 6),
        durationMs: 180_000,
        genres: i % 11 === 0 ? ["idm"] : ["drum and bass"],
      });
      stubDescriptors(catalog, id, {
        energy: 0.25 + (i % 10) * 0.07,
        danceability: 0.4 + (i % 8) * 0.06,
        melodicness: 0.2 + (i % 9) * 0.08,
      });
    }
    const peakA = createPlan(catalog, { ...peakBrief, targetDurationMs: 900_000 });
    const peakB = createPlan(catalog, { ...peakBrief, targetDurationMs: 900_000 });
    const liquidA = createPlan(catalog, { ...liquidBrief, targetDurationMs: 900_000 });
    const liquidB = createPlan(catalog, { ...liquidBrief, targetDurationMs: 900_000 });
    expect(peakA.plan.entries.map((entry) => entry.trackId)).toEqual(
      peakB.plan.entries.map((entry) => entry.trackId),
    );
    expect(liquidA.plan.entries.map((entry) => entry.trackId)).toEqual(
      liquidB.plan.entries.map((entry) => entry.trackId),
    );
    expect(peakA.explanation.selected[0]?.buckets).toMatchObject({
      moodFit: expect.any(Number) as unknown,
      joinQuality: expect.any(Number) as unknown,
      keyCoverage: expect.any(Number) as unknown,
      timeFit: expect.any(Number) as unknown,
      lookahead: expect.any(Number) as unknown,
      feedback: expect.any(Number) as unknown,
    });
  });
});

describe("structural edits invalidate changed adjacencies only (F7)", () => {
  function multiTrackPlan(catalog: ReturnType<typeof runtime>, entryCount: number) {
    for (let i = 0; i < entryCount * 3; i += 1) {
      seedTrack(catalog, {
        title: `F7 Move ${i}`,
        artist: `F7 Artist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    const created = createPlan(catalog, {
      name: "F7 move fixture",
      // W4.5 scaled tolerance (30 s): target the actual playable span of
      // `entryCount` 100 s tracks with ~22 s overlaps.
      targetDurationMs: 100_000 + (entryCount - 1) * 78_000,
      seed: 11,
      explorationWeight: 0,
    });
    // Fixture guard: the move assertions assume this many distinct entries.
    expect(created.plan.entries.length).toBe(entryCount);
    expect(new Set(created.plan.entries.map((entry) => entry.trackId)).size).toBe(entryCount);
    return created;
  }

  function transitionIdsByTrack(plan: SetPlanV1): Map<string, string> {
    const map = new Map<string, string>();
    for (const entry of plan.entries) {
      if (entry.transitionToNext) {
        map.set(entry.trackId, entry.transitionToNext.id);
      }
    }
    return map;
  }

  it("replans transitions whose incoming side changed and preserves unchanged pairs", () => {
    const catalog = runtime();
    const created = multiTrackPlan(catalog, 4);
    const order = created.plan.entries.map((entry) => entry.trackId);
    const before = transitionIdsByTrack(created.plan);

    // Move the second entry to the end: [A,B,C,D] -> [A,C,D,B].
    const moved = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      moveEntry: { entryId: created.plan.entries[1]!.id, toOrder: created.plan.entries.length - 1 },
    });
    const newOrder = moved.plan.entries.map((entry) => entry.trackId);
    expect(newOrder).toEqual([order[0], order[2], order[3], order[1]]);

    for (let i = 0; i < newOrder.length - 1; i += 1) {
      const outgoing = newOrder[i]!;
      const incoming = newOrder[i + 1]!;
      const transition = moved.plan.entries[i]!.transitionToNext!;
      // Every surviving transition is stamped for its exact pair.
      expect(transition.parameters.incomingTrackId).toBe(incoming);
      const originalIndex = order.indexOf(outgoing);
      const pairUnchanged = order[originalIndex + 1] === incoming;
      if (pairUnchanged) {
        expect(transition.id).toBe(before.get(outgoing));
      } else {
        expect(transition.id).not.toBe(before.get(outgoing));
      }
    }
    // The moved track became the last entry: no transition from it.
    expect(moved.plan.entries.at(-1)!.transitionToNext).toBeNull();
    // The explanation records that the plan was structurally edited.
    expect(moved.explanation.edited?.changedJoins.length).toBeGreaterThan(0);
    expect(catalog.setPlans.findById(created.plan.id)?.explanation.edited).toEqual(
      moved.explanation.edited,
    );
  });

  it("marks only genuinely changed joins and leaves no-op edits unmarked", () => {
    const catalog = runtime();
    const created = multiTrackPlan(catalog, 3);
    const order = created.plan.entries.map((entry) => entry.trackId);

    // Rotate the first entry to the end: [A,B,C] -> [B,C,A]. The B->C
    // adjacency is unchanged and must keep its transition.
    const moved = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      moveEntry: { entryId: created.plan.entries[0]!.id, toOrder: created.plan.entries.length - 1 },
    });
    const newOrder = moved.plan.entries.map((entry) => entry.trackId);
    expect(newOrder).toEqual([order[1], order[2], order[0]]);
    const before = transitionIdsByTrack(created.plan);
    const kept = moved.plan.entries[0]!.transitionToNext!;
    expect(kept.id).toBe(before.get(order[1]!));
    expect(kept.parameters.incomingTrackId).toBe(order[2]);

    // A window trim does not change adjacency: no edited marker.
    const trimmed = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      setTrim: {
        entryId: moved.plan.entries[0]!.id,
        sourceStartMs: 100,
        sourceEndMs: 99_900,
      },
    });
    expect(trimmed.explanation.edited).toBeUndefined();
  });
});

describe("replay from frozen context (feature 4)", () => {
  it("replays a plan from its frozen context despite newer history", () => {
    const catalog = runtime();
    for (let i = 0; i < 20; i += 1) {
      seedTrack(catalog, {
        title: `Replay ${i}`,
        artist: `Replayer ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    const brief = {
      name: "Replay source",
      targetDurationMs: 400_000,
      seed: 42,
      explorationWeight: 0,
    };
    const first = createPlan(catalog, brief);
    expect(first.plan.entries.length).toBeGreaterThanOrEqual(3);
    expect(first.explanation.variety?.historyMode).toBe("auto");

    // Replay: same brief, same seed, frozen context from the first plan.
    const replayed = createPlan(catalog, {
      ...brief,
      name: "Replay copy",
      replayFromPlanId: first.plan.id,
    });
    expect(replayed.explanation.variety?.historyMode).toBe("replay");
    expect(replayed.plan.entries.map((entry) => entry.trackId)).toEqual(
      first.plan.entries.map((entry) => entry.trackId),
    );
    expect(planFingerprint(replayed.plan)).toBe(planFingerprint(first.plan));

    // Now create a NEW plan (which changes the auto history), then replay
    // the first plan again — it must still reproduce the original selection.
    createPlan(catalog, { ...brief, name: "Interloper", seed: 99 });
    const replayedAgain = createPlan(catalog, {
      ...brief,
      name: "Replay copy 2",
      replayFromPlanId: first.plan.id,
    });
    expect(replayedAgain.plan.entries.map((entry) => entry.trackId)).toEqual(
      first.plan.entries.map((entry) => entry.trackId),
    );
    expect(planFingerprint(replayedAgain.plan)).toBe(planFingerprint(first.plan));
  });

  it("replay-of-replay carries the same frozen history context (R7)", () => {
    const catalog = runtime();
    for (let i = 0; i < 20; i += 1) {
      seedTrack(catalog, {
        title: `R7 Replay ${i}`,
        artist: `R7 Replayer ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    const brief = {
      name: "R7 replay source",
      targetDurationMs: 400_000,
      seed: 17,
      explorationWeight: 0,
    };
    // A prior qualifying plan so the original's auto history is non-empty —
    // the frozen context that replays must reproduce is real, not vacuous.
    createPlan(catalog, {
      ...brief,
      name: "History seed plan",
      seed: 3,
      targetDurationMs: 1_200_000,
    });
    const original = createPlan(catalog, { ...brief, name: "Original" });
    const frozen = original.explanation.variety!;
    expect(frozen.trackIds.length).toBeGreaterThan(0);
    expect(Object.keys(frozen.recentArtistUses ?? {}).length).toBeGreaterThan(0);

    const replay1 = createPlan(catalog, {
      ...brief,
      name: "Replay 1",
      replayFromPlanId: original.plan.id,
    });
    // Live history changes between the replays; the frozen context must not.
    createPlan(catalog, { ...brief, name: "Interloper", seed: 99 });
    const replay2 = createPlan(catalog, {
      ...brief,
      name: "Replay of replay",
      replayFromPlanId: replay1.plan.id,
    });

    const v1 = replay1.explanation.variety!;
    const v2 = replay2.explanation.variety!;
    expect(v2.historyMode).toBe("replay");
    expect(v2.referencePlanIds).toEqual(frozen.referencePlanIds);
    expect(v2.trackIds).toEqual(v1.trackIds);
    expect(v2.pairs).toEqual(v1.pairs);
    expect(v2.recentArtistUses).toEqual(frozen.recentArtistUses);
    // Same frozen context, same brief: the complete plan reproduces (W1.6).
    expect(replay2.plan.entries.map((entry) => entry.trackId)).toEqual(
      original.plan.entries.map((entry) => entry.trackId),
    );
    expect(planFingerprint(replay2.plan)).toBe(planFingerprint(original.plan));
  });
});

describe("resolved planning history is explicit and recorded (F8)", () => {
  function seededHistoryCatalog(entryCount: number) {
    const catalog = runtime();
    for (let i = 0; i < 6; i += 1) {
      seedTrack(catalog, {
        title: `F8 Prolific ${i}`,
        artist: "F8 Prolific",
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    for (let i = 0; i < 14; i += 1) {
      seedTrack(catalog, {
        title: `F8 Solo ${i}`,
        artist: `F8 Soloist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    const brief = {
      name: "F8 history",
      targetDurationMs: 100_000 * entryCount,
      seed: 3,
      explorationWeight: 0,
    };
    return { catalog, brief };
  }

  it("records the resolved auto history, mode, artist counts and policy version", () => {
    const { catalog, brief } = seededHistoryCatalog(9);
    const first = createPlan(catalog, brief);
    expect(first.plan.entries.length).toBeGreaterThanOrEqual(8);

    const second = createPlan(catalog, { ...brief, name: "F8 history 2" });
    expect(second.explanation.variety?.historyMode).toBe("auto");
    expect(second.explanation.variety?.referencePlanIds).toEqual([first.plan.id]);
    expect(second.explanation.variety?.policyVersion).toBe(2);
    expect(Object.keys(second.explanation.variety?.recentArtistUses ?? {}).length).toBeGreaterThan(
      0,
    );
    // The resolved context is persisted, not just returned.
    expect(
      catalog.setPlans.findById(second.plan.id)?.explanation.variety?.referencePlanIds,
    ).toEqual([first.plan.id]);
  });

  it("does not let a page of short drafts hide older qualifying history", () => {
    const { catalog, brief } = seededHistoryCatalog(9);
    const first = createPlan(catalog, brief);
    expect(first.plan.entries.length).toBeGreaterThanOrEqual(8);
    // Fourteen discarded 3-entry drafts push the qualifying plan beyond the
    // old 12-deep recent window; eligibility filtering before the limit must
    // still find it.
    for (let i = 0; i < 14; i += 1) {
      const draft = createPlan(catalog, {
        name: `F8 draft ${i}`,
        targetDurationMs: 300_000,
        seed: i + 1,
        explorationWeight: 0,
      });
      expect(draft.plan.entries.length).toBeLessThan(8);
    }
    const after = createPlan(catalog, { ...brief, name: "F8 after drafts" });
    expect(after.explanation.variety?.historyMode).toBe("auto");
    expect(after.explanation.variety?.referencePlanIds).toContain(first.plan.id);
  });

  it("supports an explicit off mode with empty history", () => {
    const { catalog, brief } = seededHistoryCatalog(9);
    const first = createPlan(catalog, brief);
    const off = createPlan(catalog, {
      ...brief,
      name: "F8 off",
      variety: { referencePlanIds: [], history: "off" },
    });
    expect(off.explanation.variety?.historyMode).toBe("off");
    expect(off.explanation.variety?.referencePlanIds).toEqual([]);
    expect(off.explanation.variety?.trackIds).toEqual([]);
    expect(off.explanation.variety?.recentArtistUses ?? {}).toEqual({});
    void first;
  });

  it("auto history pages by eligibility so short drafts cannot hide qualifying plans (R7)", () => {
    const catalog = runtime();
    for (let i = 0; i < 14; i += 1) {
      seedTrack(catalog, {
        title: `R7 Pool ${i}`,
        artist: `R7 Artist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    // One old QUALIFYING plan (>= VARIETY_HISTORY_MIN_ENTRIES entries).
    const qualifying = createPlan(catalog, {
      name: "Qualifying history",
      targetDurationMs: 1_200_000,
      seed: 2,
      explorationWeight: 0,
    });
    expect(qualifying.plan.entries.length).toBeGreaterThanOrEqual(VARIETY_HISTORY_MIN_ENTRIES);
    // More newer short drafts than the scan bound: on the old raw
    // page-then-filter they filled the entire window and hid the
    // qualifying plan entirely.
    for (let i = 0; i < VARIETY_AUTO_HISTORY_SCAN + 6; i += 1) {
      createPlan(catalog, {
        name: `Draft ${i}`,
        targetDurationMs: 120_000,
        seed: 100 + i,
        explorationWeight: 0,
      });
    }
    const planned = createPlan(catalog, {
      name: "After drafts",
      targetDurationMs: 400_000,
      seed: 5,
      explorationWeight: 0,
    });
    expect(planned.explanation.variety?.historyMode).toBe("auto");
    expect(planned.explanation.variety?.referencePlanIds).toContain(qualifying.plan.id);
    // The drafts themselves never qualify.
    for (const id of planned.explanation.variety?.referencePlanIds ?? []) {
      const plan = catalog.service.getSetPlan(id);
      expect(plan.entries.length).toBeGreaterThanOrEqual(VARIETY_HISTORY_MIN_ENTRIES);
    }
  });
});

describe("join inspector (batch 9)", () => {
  it("returns stored windows, alignment provenance, groove numbers and alternatives", () => {
    const catalog = runtime();
    for (let i = 0; i < 12; i += 1) {
      seedTrack(catalog, {
        title: `Inspect ${i}`,
        artist: `Inspector ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    const created = createPlan(catalog, {
      name: "Inspect fixture",
      targetDurationMs: 400_000,
      seed: 5,
      explorationWeight: 0,
    });
    expect(created.plan.entries.length).toBeGreaterThanOrEqual(3);
    const outgoing = created.plan.entries[0]!;
    const incoming = created.plan.entries[1]!;
    const transition = outgoing.transitionToNext!;

    const inspected = catalog.service.inspectTransition({
      setPlanId: created.plan.id,
      transitionId: transition.id,
    });
    expect(inspected.order).toBe(0);
    expect(inspected.outgoing.trackId).toBe(outgoing.trackId);
    expect(inspected.incoming.trackId).toBe(incoming.trackId);
    // Pair stamp from F7 identifies the exact ordered pair.
    expect(inspected.stored.pairStampTrackId).toBe(incoming.trackId);
    // Placed windows match the plan entries.
    expect(inspected.outgoing.sourceStartMs).toBe(outgoing.sourceStartMs);
    expect(inspected.outgoing.sourceEndMs).toBe(outgoing.sourceEndMs);
    expect(inspected.incoming.sourceStartMs).toBe(incoming.sourceStartMs);
    // The overlap start derives from the placed end minus the overlap.
    expect(inspected.outgoing.overlapStartSourceMs).toBe(
      outgoing.sourceEndMs - transition.durationMs * outgoing.playbackRate,
    );
    // Alignment provenance is surfaced when the planner recorded it.
    expect(inspected.alignment.offsetMs).not.toBeNaN();
    // The alternatives view is the F6 parity set with per-template blockers.
    expect(inspected.alternatives.length).toBeGreaterThan(0);
    for (const proposal of inspected.alternatives) {
      expect(Array.isArray(proposal.blockers)).toBe(true);
      expect(typeof proposal.feasible).toBe("boolean");
    }
    expect(["crossfade", "phrase_mix", "bass_swap"]).toContain(inspected.freshView?.type);

    // Unknown transition id fails closed.
    expect(() =>
      catalog.service.inspectTransition({
        setPlanId: created.plan.id,
        transitionId: crypto.randomUUID(),
      }),
    ).toThrow(/No transition/);
  });

  it("compares transition variants and repairs plans surgically", async () => {
    const catalog = runtime();
    for (let i = 0; i < 12; i += 1) {
      seedTrack(catalog, {
        title: `Compare ${i}`,
        artist: `Comparator ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    const created = createPlan(catalog, {
      name: "Compare fixture",
      targetDurationMs: 400_000,
      seed: 7,
      explorationWeight: 0,
    });
    expect(created.plan.entries.length).toBeGreaterThanOrEqual(3);
    const transition = created.plan.entries[0]!.transitionToNext!;

    // Variant comparison on virtual tracks (no files): the STRICT shared
    // freeze (S8) rejects with the domain error instead of enqueueing a
    // weakened legacy request.
    await expect(
      catalog.service.compareTransitionVariants({
        setPlanId: created.plan.id,
        transitionId: transition.id,
      }),
    ).rejects.toThrow(/could not be read|No transition/i);
    const queuedPreviews = catalog.db
      .prepare("SELECT COUNT(*) AS n FROM render_jobs WHERE kind = 'preview'")
      .get() as { n: number };
    expect(queuedPreviews.n).toBe(0);

    // Surgical repair: replace the incoming track of join 0 with a spare
    // (not already in the plan) so the plan stays valid. The invariant:
    // only the joins touching the replaced track change; all others keep
    // their exact transition IDs and types.
    const planTrackIds = new Set(created.plan.entries.map((entry) => entry.trackId));
    const replacement = catalog.repository.listAll().find((track) => !planTrackIds.has(track.id))!;
    expect(replacement).toBeDefined();
    const repaired = catalog.service.repairSetPlan({
      setPlanId: created.plan.id,
      entryId: created.plan.entries[0]!.id,
      newIncomingTrackId: replacement.id,
    });
    expect(repaired.diff.replacedTrack.toTitle).toBe(replacement.title);
    const newEntries = [...repaired.plan.entries].sort((a, b) => a.order - b.order);
    expect(newEntries[1]!.trackId).toBe(replacement.id);
    // Other entries keep their tracks.
    for (let i = 2; i < newEntries.length; i += 1) {
      expect(newEntries[i]!.trackId).toBe(created.plan.entries[i]!.trackId);
    }
    // Only the joins touching the replaced track changed. Replacing entry 1
    // changes join 0 (its outgoing join) and join 1 (its incoming join).
    const changedOrders = repaired.diff.changedJoins.map((join) => join.order);
    expect(changedOrders).toEqual([0, 1]);
    // Every other join kept its exact treatment.
    for (const preserved of repaired.diff.preservedJoins) {
      const before = created.plan.entries[preserved.order]?.transitionToNext;
      expect(before).toBeDefined();
      expect(before!.type).toBe(preserved.type);
    }
    // No unexpected changes outside the replaced pair.
    for (const changed of repaired.diff.changedJoins) {
      expect(changed.reason).not.toContain("unexpected");
    }
  });

  it("re-derives replacement rates, stamps edited, and diffs effective treatments (S3)", () => {
    const catalog = runtime();
    for (let i = 0; i < 16; i += 1) {
      const id = seedTrack(catalog, {
        title: `S3 Chain ${i}`,
        artist: `S3 Artist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
      stubDescriptors(catalog, id, {});
    }
    const created = createPlan(catalog, {
      name: "S3 fixture",
      targetDurationMs: 700_000,
      seed: 9,
      explorationWeight: 0,
    });
    const sorted = [...created.plan.entries].sort((a, b) => a.order - b.order);
    expect(sorted.length).toBeGreaterThanOrEqual(4);
    // Replace the incoming side of a join whose OUTGOING track is 174 BPM
    // with a 178 BPM spare; the chain targets 174.
    const bpmOf = (id: string) => catalog.repository.findById(id)?.bpm ?? null;
    const joinIndex = sorted.findIndex(
      (entry, i) => i >= 1 && i + 1 < sorted.length && bpmOf(entry.trackId) === 174,
    );
    expect(joinIndex).toBeGreaterThanOrEqual(0);
    const replacedEntryId = sorted[joinIndex + 1]!.id;
    // Seed the replacement AFTER planning so selection cannot absorb it.
    // 172 BPM (0.66% off the 174 chain) guarantees the rebuilt pair aligns
    // (well inside the 3% tempo tolerance, straight grids, no structural
    // conflict) regardless of the seeded UUID tie-breaks that otherwise
    // vary plan composition between runs.
    const fastId = seedTrack(catalog, {
      title: "S3 Spare Fast",
      artist: "S3 Spare Artist",
      bpm: 172,
      camelot: "8A",
      energy: 5,
      durationMs: 100_000,
    });
    stubDescriptors(catalog, fastId, {}, { bpm: 172 });
    const fast = catalog.repository.findById(fastId)!;
    const repaired = catalog.service.repairSetPlan({
      setPlanId: created.plan.id,
      entryId: sorted[joinIndex]!.id,
      newIncomingTrackId: fast.id,
    });

    // S3 defect: the replaced entry kept the placeholder rate 1.0 while the
    // join targeted 174 BPM. With an all-174 plan and a 172 spare, the
    // rebuilt pair deterministically derives incoming rate 174/172.
    const after = [...repaired.plan.entries].sort((a, b) => a.order - b.order);
    const replacedIndex = after.findIndex((entry) => entry.id === replacedEntryId);
    expect(replacedIndex).toBe(joinIndex + 1);
    const rebuiltJoin = after[joinIndex]!.transitionToNext!;
    expect(["phrase_mix", "bass_swap"]).toContain(rebuiltJoin.type);
    expect(after[replacedIndex]!.playbackRate).toBeGreaterThan(1.001);
    expect(after[replacedIndex]!.playbackRate).toBeLessThan(1.05);
    expect(after[replacedIndex]!.playbackRate).toBeCloseTo(174 / 172, 3);
    expect(after[replacedIndex]!.rateSource).toBeUndefined();
    // The join's transition targets a consistent chain tempo.
    expect(
      typeof rebuiltJoin.parameters.targetBpm === "number" ? rebuiltJoin.parameters.targetBpm : 0,
    ).toBeLessThan(176);

    // The replacement is recorded as an edited plan with changed pairs.
    expect(repaired.diff.replacedTrack.toTitle).toBe(fast.title);
    expect(repaired.explanation.edited).toBeDefined();
    expect(repaired.explanation.edited?.changedJoins.length).toBeGreaterThan(0);

    // The effective diff: changed joins carry before/after treatments
    // including rates; the reason labels name the correct side (the join at
    // joinIndex is the replaced track's INCOMING join).
    const changedOrders = repaired.diff.changedJoins.map((row) => row.order).sort((a, b) => a - b);
    expect(changedOrders).toEqual([joinIndex, joinIndex + 1]);
    const incomingJoinChange = repaired.diff.changedJoins.find((row) => row.order === joinIndex)!;
    expect(incomingJoinChange.reason).toMatch(/incoming join of the replaced track/);
    expect(incomingJoinChange.after.incomingRate ?? 1).toBeCloseTo(174 / 172, 3);
    for (const preserved of repaired.diff.preservedJoins) {
      expect(preserved.treatment.type).toBe(preserved.type);
    }

    // Same-track replacement is a no-op: nothing changes, and the
    // explanation is returned untouched (an earlier edit's marker may
    // legitimately persist — a no-op must not add or clear one).
    const before = catalog.service.getSetPlan(created.plan.id);
    const editedBefore = JSON.stringify(
      catalog.service.requirePlan(created.plan.id).explanation.edited ?? null,
    );
    const noop = catalog.service.repairSetPlan({
      setPlanId: created.plan.id,
      entryId: sorted[joinIndex]!.id,
      newIncomingTrackId: after[replacedIndex]!.trackId,
    });
    expect(noop.diff.changedJoins).toEqual([]);
    expect(JSON.stringify(noop.explanation.edited ?? null)).toBe(editedBefore);
    expect(
      [...noop.plan.entries].sort((a, b) => a.order - b.order).map((entry) => entry.trackId),
    ).toEqual([...before.entries].sort((a, b) => a.order - b.order).map((e) => e.trackId));

    // An intentional rate pin survives later rebuilds verbatim.
    const pinned = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      setPlaybackRate: { entryId: sorted[0]!.id, playbackRate: 1.005 },
    });
    const pinnedEntry = pinned.plan.entries.find((entry) => entry.id === sorted[0]!.id)!;
    expect(pinnedEntry.rateSource).toBe("pinned");
    const rebuilt = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      setTrim: {
        entryId: after[after.length - 1]!.id,
        sourceStartMs: 100,
        sourceEndMs: 99_900,
      },
    });
    const rebuiltEntry = rebuilt.plan.entries.find((entry) => entry.id === sorted[0]!.id)!;
    expect(rebuiltEntry.playbackRate).toBe(1.005);
    expect(rebuiltEntry.rateSource).toBe("pinned");
  });

  it("rejects an invalid replacement without mutating the stored plan (S3)", () => {
    const catalog = runtime();
    for (let i = 0; i < 12; i += 1) {
      seedTrack(catalog, {
        title: `S3b ${i}`,
        artist: `S3b Artist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    const created = createPlan(catalog, {
      name: "S3b fixture",
      targetDurationMs: 400_000,
      seed: 10,
      explorationWeight: 0,
    });
    const sorted = [...created.plan.entries].sort((a, b) => a.order - b.order);
    const before = JSON.stringify(catalog.service.getSetPlan(created.plan.id));
    // Replacing with a track ALREADY in the plan duplicates it and must
    // fail validation — leaving the stored plan unchanged.
    expect(() =>
      catalog.service.repairSetPlan({
        setPlanId: created.plan.id,
        entryId: sorted[0]!.id,
        newIncomingTrackId: sorted[sorted.length - 1]!.trackId,
      }),
    ).toThrow();
    expect(JSON.stringify(catalog.service.getSetPlan(created.plan.id))).toBe(before);
  });

  it("strict comparison freezing rejects unreadable sources without enqueueing weak work (R2/S8)", async () => {
    const catalog = runtime();
    // Virtual tracks: no real audio files exist. Per S8 the comparison's
    // shared freeze is STRICT — the whole comparison rejects with the
    // actionable domain error, and NO job enters the queue with a weakened
    // "legacy" identity (previously per-variant enqueue failures were
    // reported while the frozen request silently lacked content hashes).
    for (let i = 0; i < 12; i += 1) {
      seedTrack(catalog, {
        title: `Lifecycle ${i}`,
        artist: `Lifecycler ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    const created = createPlan(catalog, {
      name: "Lifecycle fixture",
      targetDurationMs: 400_000,
      seed: 11,
      explorationWeight: 0,
    });
    const transition = created.plan.entries[0]!.transitionToNext!;
    await expect(
      catalog.service.compareTransitionVariants({
        setPlanId: created.plan.id,
        transitionId: transition.id,
      }),
    ).rejects.toThrow(/could not be read to freeze render-input identity/i);
    const queuedPreviews = catalog.db
      .prepare("SELECT COUNT(*) AS n FROM render_jobs WHERE kind = 'preview'")
      .get() as { n: number };
    expect(queuedPreviews.n).toBe(0);
  });

  it("validates saved rates after selection instead of trusting them (S7)", () => {
    const catalog = runtime();
    const outId = seedTrack(catalog, {
      title: "S7 Out",
      artist: "S7 Out Artist",
      bpm: 174,
      camelot: "8A",
      energy: 5,
      durationMs: 100_000,
    });
    const inId = seedTrack(catalog, {
      title: "S7 In",
      artist: "S7 In Artist",
      bpm: 174,
      camelot: "8A",
      energy: 5,
      durationMs: 100_000,
    });
    stubDescriptors(catalog, outId, {});
    stubDescriptors(catalog, inId, {});
    // Saved rates of 1.2 with NO excessive-tempo override: the reproduced
    // defect returned both aligned templates feasible with no blockers
    // because propose validated the freshly DERIVED rates (1.0) and then
    // replaced them with the saved ones without re-checking.
    const planned = catalog.service.planTransition({
      outgoingTrackId: outId,
      incomingTrackId: inId,
      preferredType: "any",
      savedWindow: {
        outgoingMixOutMs: 60_000,
        incomingMixInMs: 20_000,
        barCount: 16,
        outgoingRate: 1.2,
        incomingRate: 1.2,
      },
    });
    for (const proposal of planned.proposals) {
      if (proposal.type === "crossfade") continue;
      expect(proposal.feasible).toBe(false);
      expect(proposal.blockers.join(" ")).toMatch(/rate/i);
    }
  });

  it("window recovery keeps source-time coordinates at unequal tempos (T1)", async () => {
    const { chooseTransition } = await import("../src/planning/timeline.ts");
    const downbeatsFor = (bpm: number) => {
      const out: number[] = [];
      const beat = (4 * 60_000) / bpm;
      for (let t = 0; t < 200_000; t += beat * 4) {
        out.push(Number(t.toFixed(3)));
      }
      return out;
    };
    const analysisFor = (bpm: number, syncopation: number[], dropAtBar: number | null) => ({
      gridOk: true,
      bpm,
      canonicalBpm: bpm,
      bpmHint: null,
      bpmHintConfidence: null,
      suggestedEnergy: 6,
      introStartMs: null,
      outroStartMs: null,
      outroEndMs: null,
      introLenMs: null,
      outroLenMs: null,
      sections: dropAtBar
        ? [
            {
              type: "drop" as const,
              startMs: dropAtBar * ((4 * 60_000) / bpm),
              endMs: (dropAtBar + 16) * ((4 * 60_000) / bpm),
              startBar: dropAtBar,
              endBar: dropAtBar + 16,
              confidence: 0.9,
              sectionEnergy: 0.9,
            },
          ]
        : [],
      downbeatTimesMs: downbeatsFor(bpm),
      downbeatConfidence: 0.9,
      beatTimesMs: [],
      headEnergy: null,
      tailEnergy: null,
      integratedLufs: null,
      keyConfidence: null,
      audioStartMs: null,
      audioEndMs: null,
      mixInMs: null,
      mixOutMs: null,
      tempoStability: null,
      descriptors: {
        energy: null,
        danceability: null,
        valence: null,
        acousticness: null,
        melodicness: null,
        subBassRatio: null,
        brightness: null,
        suggestedEnergy: 6,
        bars: {
          rms: Array.from({ length: 144 }, () => 0.5),
          syncopation,
        },
      },
    });
    const track = (id: string, bpm: number, syncopation: number[], dropAtBar: number | null) => ({
      id,
      durationMs: 200_000,
      energy: 5,
      bpm,
      camelotKey: "8A",
      analysis: analysisFor(bpm, syncopation, dropAtBar),
    });

    const straight = Array.from({ length: 144 }, () => 0.05);
    const regional = Array.from({ length: 144 }, (_, bar) => (bar >= 16 && bar < 32 ? 0.95 : 0.05));
    // Missing evidence EVERYWHERE except the conflicted region: no shift
    // candidate (+16/-16/+32/-32) lands on measured material, so none is a
    // measured recovery and the crossfade fallback must stand.
    const conflictedThenNull = Array.from({ length: 144 }, (_, bar) =>
      bar >= 16 && bar < 32 ? 0.95 : (null as unknown as number),
    );

    // T1's reproduced case: 174 outgoing, 178 incoming. The old output-time
    // shift introduced ~162 ms of projected beat residual; the source-time
    // shift must land on the incoming's own grid (residual ~0) and the
    // alignment bake must describe the new interval.
    for (const incomingBpm of [170, 178]) {
      const outgoing = track("t1-out", 174, straight, null);
      const incoming = track(`t1-in-${incomingBpm}`, incomingBpm, regional, 32);
      const chosen = chooseTransition(outgoing, incoming, {
        chainTargetBpm: 174,
      });
      expect(chosen.transition.type).toBe("phrase_mix");
      const shift = chosen.transition.parameters.windowShiftBars as number;
      expect(shift).toBeGreaterThanOrEqual(16);
      // The incoming grid projects the shifted mix-in onto its own beat
      // grid: nearest downbeat distance ~0, not ~160 ms.
      const incomingBeatMs = (4 * 60_000) / incomingBpm;
      const mixIn = chosen.transition.parameters.mixInMs as number;
      const downbeat = incoming.analysis.downbeatTimesMs[0] ?? 0;
      const phase =
        (((mixIn - downbeat) % (incomingBeatMs * 4)) + incomingBeatMs * 4) % (incomingBeatMs * 4);
      const distanceToBar = Math.min(phase, incomingBeatMs * 4 - phase);
      expect(distanceToBar).toBeLessThan(5);
      // The alignment bake refreshed the offset for the new interval.
      expect(chosen.transition.parameters.downbeatOffsetMs).toBeDefined();
    }

    // Unknown evidence after the conflicted region is NOT a recovery: the
    // crossfade fallback stands instead of a claimed resolution.
    const outgoing = track("t1-out2", 174, straight, null);
    const unknown = track("t1-unknown", 174, conflictedThenNull, 32);
    const fallback = chooseTransition(outgoing, unknown, { chainTargetBpm: 174 });
    if (fallback.transition.type === "phrase_mix") {
      // If it aligned, it must NOT claim a shift-based resolution on
      // missing evidence.
      expect(fallback.transition.parameters.windowShiftReason).toBeUndefined();
    } else {
      expect(fallback.transition.parameters.reason).toBe("groove-syncopation-conflict");
    }
  });

  it("recovers a structurally conflicted join with a whole-phrase window shift before crossfading (Batch D)", async () => {
    const { chooseTransition } = await import("../src/planning/timeline.ts");
    const barMs = (4 * 60_000) / 174;
    const downbeats: number[] = [];
    for (let t = 0; t < 200_000; t += barMs) {
      downbeats.push(Number(t.toFixed(3)));
    }
    const analysisFor = (syncopation: number[], dropAtBar: number | null) => ({
      gridOk: true,
      bpm: 174,
      canonicalBpm: 174,
      bpmHint: null,
      bpmHintConfidence: null,
      suggestedEnergy: 6,
      introStartMs: null,
      outroStartMs: null,
      outroEndMs: null,
      introLenMs: null,
      outroLenMs: null,
      sections: dropAtBar
        ? [
            {
              type: "drop" as const,
              startMs: dropAtBar * barMs,
              endMs: (dropAtBar + 16) * barMs,
              startBar: dropAtBar,
              endBar: dropAtBar + 16,
              confidence: 0.9,
              sectionEnergy: 0.9,
            },
          ]
        : [],
      downbeatTimesMs: downbeats,
      downbeatConfidence: 0.9,
      beatTimesMs: [],
      headEnergy: null,
      tailEnergy: null,
      integratedLufs: null,
      keyConfidence: null,
      audioStartMs: null,
      audioEndMs: null,
      mixInMs: null,
      mixOutMs: null,
      tempoStability: null,
      descriptors: {
        energy: null,
        danceability: null,
        valence: null,
        acousticness: null,
        melodicness: null,
        subBassRatio: null,
        brightness: null,
        suggestedEnergy: 6,
        bars: {
          rms: Array.from({ length: 144 }, () => 0.5),
          syncopation,
        },
      },
    });
    const track = (id: string, syncopation: number[], dropAtBar: number | null) => ({
      id,
      durationMs: 200_000,
      energy: 5,
      bpm: 174,
      camelotKey: "8A",
      analysis: analysisFor(syncopation, dropAtBar),
    });
    const straight = Array.from({ length: 144 }, () => 0.05);
    const regional = Array.from({ length: 144 }, (_, bar) => (bar >= 16 && bar < 32 ? 0.95 : 0.05));
    const allConflict = Array.from({ length: 144 }, () => 0.95);

    // Drop at bar 32 anchors the incoming's 16-bar window at bars 16-31 —
    // the conflicted region. Recovery shifts a whole phrase onto clean
    // material and the join aligns with recorded provenance.
    const outgoing = track("d1-out", straight, null);
    const incoming = track("d1-in", regional, 32);
    const chosen = chooseTransition(outgoing, incoming, { chainTargetBpm: 174 });
    expect(chosen.transition.type).toBe("phrase_mix");
    expect(chosen.transition.parameters.windowShiftBars).toBe(16);
    expect(chosen.transition.parameters.windowShiftReason).toBe(
      "groove-syncopation-conflict-resolved",
    );

    // When EVERY candidate window conflicts, the crossfade fallback stands.
    const hopeless = track("d1-hopeless", allConflict, 32);
    const fallback = chooseTransition(outgoing, hopeless, { chainTargetBpm: 174 });
    expect(fallback.transition.type).toBe("crossfade");
    expect(fallback.transition.parameters.reason).toBe("groove-syncopation-conflict");
  });

  it("applying a transition preserves its incoming rate through rebuild (T4)", () => {
    const catalog = runtime();
    for (let i = 0; i < 16; i += 1) {
      const id = seedTrack(catalog, {
        title: `T4 Chain ${i}`,
        artist: `T4 Artist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 200_000,
      });
      stubDescriptors(catalog, id, {});
    }
    const created = createPlan(catalog, {
      name: "T4 fixture",
      targetDurationMs: 700_000,
      seed: 21,
      explorationWeight: 0,
    });
    const sorted = [...created.plan.entries].sort((a, b) => a.order - b.order);
    expect(sorted.length).toBeGreaterThanOrEqual(4);
    // Apply a proposal-style transition to join 1 with EXPLICIT rates and
    // fresh parameters that (as real callers supply them) lack the internal
    // incomingTrackId stamp.
    const outgoing = sorted[1]!;
    const incoming = sorted[2]!;
    const applied = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      applyTransition: {
        entryId: outgoing.id,
        type: "phrase_mix",
        durationMs: 22_069,
        outgoingPlaybackRate: 1,
        incomingPlaybackRate: 0.98,
        outgoingSourceStartMs: 0,
        outgoingSourceEndMs: 120_000,
        incomingSourceStartMs: 30_000,
        incomingSourceEndMs: 199_000,
        parameters: { barCount: 16, targetBpm: 174 },
      },
    });
    const appliedSorted = [...applied.plan.entries].sort((a, b) => a.order - b.order);
    expect(appliedSorted[2]!.playbackRate).toBeCloseTo(0.98, 3);

    // The T4 defect: the NEXT rebuild (any later edit anywhere) treated the
    // supplied incoming rate as untrusted - because the fresh parameters
    // lacked the pair stamp - and reset it to 1.0 while the kept transition
    // suppressed chooser re-derivation.
    const rebuilt = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      setTrim: {
        entryId: appliedSorted[appliedSorted.length - 1]!.id,
        sourceStartMs: 100,
        sourceEndMs: 99_900,
      },
    });
    const rebuiltSorted = [...rebuilt.plan.entries].sort((a, b) => a.order - b.order);
    expect(rebuiltSorted[2]!.playbackRate).toBeCloseTo(0.98, 3);
    // The applied pair stamp survives and identifies the exact pair.
    const transition = rebuiltSorted[1]!.transitionToNext!;
    expect(transition.parameters.incomingTrackId).toBe(incoming.trackId);
    expect(transition.type).toBe("phrase_mix");
  });

  it("rejects a saved overlap that does not fit instead of clamping it (T5)", () => {
    const catalog = runtime();
    // The review's reproduction shape: 200-second tracks, a stored
    // 22,069 ms overlap starting at outgoing 190,000 ms (only 10 s of
    // material) and incoming 199,000 ms (only 1 s). The old path silently
    // reconstructed the outgoing interval as 177,931-200,000 and returned
    // both aligned templates FEASIBLE with no blockers.
    const outId = seedTrack(catalog, {
      title: "T5 Out",
      artist: "T5 Out Artist",
      bpm: 174,
      camelot: "8A",
      energy: 5,
      durationMs: 200_000,
    });
    const inId = seedTrack(catalog, {
      title: "T5 In",
      artist: "T5 In Artist",
      bpm: 174,
      camelot: "8A",
      energy: 5,
      durationMs: 200_000,
    });
    stubDescriptors(catalog, outId, {});
    stubDescriptors(catalog, inId, {});
    const planned = catalog.service.planTransition({
      outgoingTrackId: outId,
      incomingTrackId: inId,
      preferredType: "any",
      savedWindow: {
        outgoingMixOutMs: 190_000,
        incomingMixInMs: 199_000,
        barCount: 16,
        outgoingRate: 1,
        incomingRate: 1,
        durationMs: 22_069,
      },
    });
    for (const proposal of planned.proposals) {
      if (proposal.type === "crossfade") continue;
      expect(proposal.feasible).toBe(false);
      expect(proposal.blockers.join(" ")).toMatch(/does not fit/);
    }
    // The FIT interval also rejects: outgoing overlap fits but the incoming
    // side has 1 s of material.
    const fitPlanned = catalog.service.planTransition({
      outgoingTrackId: outId,
      incomingTrackId: inId,
      preferredType: "any",
      savedWindow: {
        outgoingMixOutMs: 170_000,
        incomingMixInMs: 199_000,
        barCount: 16,
        outgoingRate: 1,
        incomingRate: 1,
        durationMs: 22_069,
      },
    });
    for (const proposal of fitPlanned.proposals) {
      if (proposal.type === "crossfade") continue;
      expect(proposal.feasible).toBe(false);
      expect(proposal.blockers.some((b) => b.includes("incoming overlap does not fit"))).toBe(true);
    }
  });

  it("drops the resolved-placement flag when a window edit invalidates alignment (S1)", () => {
    const catalog = runtime();
    for (let i = 0; i < 12; i += 1) {
      seedTrack(catalog, {
        title: `S1 Fix ${i}`,
        artist: `S1 Artist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    const created = createPlan(catalog, {
      name: "S1 fixture",
      targetDurationMs: 400_000,
      seed: 5,
      explorationWeight: 0,
    });
    const sorted = [...created.plan.entries].sort((a, b) => a.order - b.order);
    // A normally generated aligned join carries the resolved contract.
    const alignedIndex = sorted.findIndex(
      (entry) => entry.transitionToNext?.parameters.resolvedJoin != null,
    );
    expect(alignedIndex).toBeGreaterThanOrEqual(0);
    const aligned = sorted[alignedIndex]!;

    // Edit the INCOMING side of that join (trim the next entry's window).
    const edited = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      setTrim: {
        entryId: sorted[alignedIndex + 1]!.id,
        sourceStartMs: 100,
        sourceEndMs: 99_900,
      },
    });
    const editedTransition = edited.plan.entries.find(
      (e) => e.id === aligned.id,
    )!.transitionToNext!;
    expect(editedTransition.parameters.alignmentInvalidated).toBe("window-edited");
    // S1: the prior-parameters spread re-introduced the resolved marker
    // alongside the invalidation marker, so the renderer kept taking its
    // early exit and never applied the recomputed placement. Resolved and
    // invalidated placement must be mutually exclusive.
    expect(editedTransition.parameters.resolvedJoin).toBeUndefined();

    // A no-op trim changes nothing: the invalidated join keeps its marker
    // and stays without the resolved flag, and no other join is touched.
    const before = catalog.service.getSetPlan(created.plan.id);
    const untouched = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      setTrim: {
        entryId: sorted[alignedIndex + 1]!.id,
        sourceStartMs: 100,
        sourceEndMs: 99_900,
      },
    });
    const stillInvalidated = untouched.plan.entries.find(
      (e) => e.id === aligned.id,
    )!.transitionToNext!;
    expect(stillInvalidated.parameters.alignmentInvalidated).toBe("window-edited");
    expect(stillInvalidated.parameters.resolvedJoin).toBeUndefined();
    const otherAligned = sorted.findIndex(
      (entry, i) =>
        i !== alignedIndex &&
        i !== alignedIndex + 1 &&
        entry.transitionToNext?.parameters.resolvedJoin != null,
    );
    if (otherAligned >= 0) {
      const other = untouched.plan.entries.find(
        (e) => e.id === sorted[otherAligned]!.id,
      )!.transitionToNext!;
      expect(other.parameters.alignmentInvalidated).toBeUndefined();
    }
    void before;
  });

  it("keeps the resolver's corrected outgoing position over a raw manual cue (S2)", () => {
    const catalog = runtime();
    // The S2 scenario: the outgoing's manual outro cue sits OFF its own
    // grid (bar 52 + 140 ms) and the incoming's grid phase differs, so the
    // chooser's alignment bake CORRECTS the outgoing mix-out back onto the
    // grid (a -140 ms correction = exactly bar 52). Final entry
    // construction previously restored the RAW cue while keeping the
    // corrected incoming side - a 140 ms inter-deck phase error.
    const barMs = (4 * 60_000) / 174;
    const beatMs = 60_000 / 174;
    const phaseMs = 140; // incoming grid leads the outgoing grid
    const rawCueMs = 52 * barMs + 140;
    const gridFor = (phase: number) => {
      const beats: number[] = [];
      for (let t = phase; t < 200_000; t += beatMs) {
        beats.push(Number(t.toFixed(3)));
      }
      const downbeats: number[] = [];
      for (let t = phase; t < 200_000; t += barMs) {
        downbeats.push(Number(t.toFixed(3)));
      }
      return { beats, downbeats };
    };
    const lowGrid = gridFor(0);
    const highGrid = gridFor(phaseMs);
    const lowIds = new Set<string>();
    const highIds = new Set<string>();
    for (let i = 0; i < 12; i += 1) {
      const high = i % 2 === 1;
      const grid = high ? highGrid : lowGrid;
      const id = seedTrack(catalog, {
        title: `S2 ${high ? "In" : "Out"} ${i}`,
        artist: `S2 Artist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: high ? 7 : 3,
        durationMs: 200_000,
      });
      (high ? highIds : lowIds).add(id);
      catalog.analyses.upsert({
        trackId: id,
        analyzerName: DSP_ANALYZER_NAME,
        analyzerVersion: "3.0.0",
        bpm: 174,
        bpmConfidence: 0.9,
        bpmRaw: 174,
        referenceBpm: null,
        beatTimesMs: grid.beats,
        downbeatTimesMs: grid.downbeats,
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
        descriptors: {
          ...testSonicDescriptors(),
          bars: {
            rms: Array.from({ length: 144 }, () => 0.5),
            syncopation: Array.from({ length: 144 }, () => 0.05),
          },
        },
        engineRuntimeMs: 1,
        analyzedAt: new Date().toISOString(),
        suggestedCues: [],
        // Drop-anchored windows need an incoming drop with a start bar.
        sections: high
          ? [
              {
                type: "drop" as const,
                startMs: phaseMs + 20 * barMs,
                endMs: phaseMs + 40 * barMs,
                startBar: 20,
                endBar: 40,
                confidence: 0.9,
                sectionEnergy: 0.9,
              },
            ]
          : [],
      });
      if (!high) {
        // Off-grid manual outro_start cue on every OUTGOING-side track.
        catalog.service.setCuePoints(id, [
          { type: "outro_start", positionMs: Math.round(rawCueMs), label: "manual out" },
        ]);
      }
    }
    const created = createPlan(catalog, {
      name: "S2 fixture",
      targetDurationMs: 400_000,
      seed: 8,
      explorationWeight: 0,
    });
    const sorted = [...created.plan.entries].sort((a, b) => a.order - b.order);
    // A low -> high aligned join carries the scenario (manual-cued outgoing,
    // phase-shifted drop-anchored incoming).
    const joinIndex = sorted.findIndex(
      (entry, i) =>
        entry.transitionToNext?.parameters.resolvedJoin != null &&
        lowIds.has(entry.trackId) &&
        i + 1 < sorted.length &&
        highIds.has(sorted[i + 1]!.trackId),
    );
    expect(joinIndex).toBeGreaterThanOrEqual(0);
    const outgoing = sorted[joinIndex]!;
    const transition = outgoing.transitionToNext!;

    const mixOut = transition.parameters.mixOutMs as number;
    // S2 defect: the raw manual cue (bar 52 + 140 ms) came back verbatim,
    // discarding the alignment correction.
    expect(Math.abs(mixOut - rawCueMs)).toBeGreaterThan(50);
    // The resolver's corrected position is grid-aligned: within 5 ms of a
    // whole bar multiple of the outgoing grid (phase 0).
    const phase = ((mixOut % barMs) + barMs) % barMs;
    const distanceToBar = Math.min(phase, barMs - phase);
    expect(distanceToBar).toBeLessThan(5);
  });

  it("invalidates alignment on transition and rate edits, not on no-ops (S1)", () => {
    const catalog = runtime();
    for (let i = 0; i < 12; i += 1) {
      seedTrack(catalog, {
        title: `S1b ${i}`,
        artist: `S1b Artist ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: 5,
        durationMs: 100_000,
      });
    }
    const makePlan = (seed: number) =>
      createPlan(catalog, {
        name: `S1b fixture ${seed}`,
        targetDurationMs: 400_000,
        seed,
        explorationWeight: 0,
      });
    const marker = (
      plan: {
        plan: {
          entries: Array<{
            id: string;
            transitionToNext: { parameters: Record<string, unknown> } | null;
          }>;
        };
      },
      entryId: string,
    ) =>
      plan.plan.entries.find((e) => e.id === entryId)!.transitionToNext?.parameters
        .alignmentInvalidated;

    // Transition edits: a no-op keeps the resolved state; a duration change
    // invalidates that join's alignment.
    const planA = makePlan(6);
    const sortedA = [...planA.plan.entries].sort((a, b) => a.order - b.order);
    const alignedA = sortedA.findIndex(
      (entry) => entry.transitionToNext?.parameters.resolvedJoin != null,
    );
    expect(alignedA).toBeGreaterThanOrEqual(0);
    const prior = sortedA[alignedA]!.transitionToNext!;
    const noop = catalog.service.updateSetPlan({
      setPlanId: planA.plan.id,
      setTransition: {
        entryId: sortedA[alignedA]!.id,
        type: prior.type,
        durationMs: prior.durationMs,
      },
    });
    expect(marker(noop, sortedA[alignedA]!.id)).toBeUndefined();
    const transitionEdited = catalog.service.updateSetPlan({
      setPlanId: planA.plan.id,
      setTransition: {
        entryId: sortedA[alignedA]!.id,
        type: prior.type,
        durationMs: prior.durationMs + 1000,
      },
    });
    expect(marker(transitionEdited, sortedA[alignedA]!.id)).toBe("transition-edited");
    // Once invalidated, the resolved marker is gone and stays gone.
    expect(
      transitionEdited.plan.entries.find((e) => e.id === sortedA[alignedA]!.id)!.transitionToNext!
        .parameters.recipeVersion,
    ).toBeUndefined();

    // Rate edits: a rate change invalidates BOTH joins touching the entry;
    // a no-op rate keeps resolved state.
    const planB = makePlan(7);
    const sortedB = [...planB.plan.entries].sort((a, b) => a.order - b.order);
    const alignedB = sortedB.findIndex(
      (entry) => entry.transitionToNext?.parameters.resolvedJoin != null,
    );
    expect(alignedB).toBeGreaterThanOrEqual(0);
    const rateEdited = catalog.service.updateSetPlan({
      setPlanId: planB.plan.id,
      setPlaybackRate: { entryId: sortedB[alignedB]!.id, playbackRate: 1.01 },
    });
    expect(marker(rateEdited, sortedB[alignedB]!.id)).toBe("rate-edited");
    if (alignedB > 0) {
      expect(marker(rateEdited, sortedB[alignedB - 1]!.id)).toBe("rate-edited");
    }
    const rateNoop = catalog.service.updateSetPlan({
      setPlanId: planB.plan.id,
      setPlaybackRate: { entryId: sortedB[alignedB]!.id, playbackRate: 1.01 },
    });
    // No new invalidation on an unrelated join from the no-op.
    const lastJoin = sortedB[sortedB.length - 2]!.id;
    if (lastJoin !== sortedB[alignedB]!.id) {
      expect(marker(rateNoop, lastJoin)).toBeUndefined();
    }
  });

  it("evaluates variant feasibility on the saved join's windows, not fresh proposals (R14)", async () => {
    const fileRoot = path.join(
      os.tmpdir(),
      `dnb-r14-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(path.join(fileRoot, "library"), { recursive: true });
    cleanups.push(() => rm(fileRoot, { recursive: true, force: true }));
    const catalog = runtime();
    // The structural gate compares the two sides' LOCAL syncopation at the
    // join coordinates. Low tracks are straight everywhere (0.05); High
    // tracks carry one heavily-syncopated region at bars 52-67 (0.95, gap
    // 0.90 > PLANNER_GROOVE_STRUCTURAL_CONFLICT_GAP 0.58). A fresh proposal
    // finds a clean early window for any pair; a SAVED join at bars 52-67
    // structurally conflicts. The region sits late enough that a join there
    // still leaves every entry its 90 s minimum playable span on 200 s
    // tracks (per the catalog ROWS; tiny real files satisfy the strict
    // S8 freeze without execution).
    const barMs = (4 * 60_000) / 174;
    const straight = Array.from({ length: 144 }, () => 0.05);
    const regional = Array.from({ length: 144 }, (_, bar) => (bar >= 52 && bar < 68 ? 0.95 : 0.05));
    const lowIds = new Set<string>();
    const highIds = new Set<string>();
    for (let i = 0; i < 12; i += 1) {
      const high = i % 2 === 1;
      const title = `${high ? "HighCtx" : "LowCtx"} ${i}`;
      await writeSineWav(path.join(fileRoot, "library", `${title}.wav`), {
        title,
        durationMs: 1000,
      });
      const id = seedTrack(catalog, {
        title,
        artist: `Saver ${i}`,
        bpm: 174,
        camelot: "8A",
        energy: high ? 7 : 3,
        durationMs: 200_000,
        filePath: path.join(fileRoot, "library", `${title}.wav`),
      });
      (high ? highIds : lowIds).add(id);
      stubDescriptors(catalog, id, {
        bars: {
          rms: Array.from({ length: 144 }, () => 0.5),
          syncopation: high ? regional : straight,
        },
      });
    }
    const created = createPlan(catalog, {
      name: "R14 saved-context fixture",
      targetDurationMs: 400_000,
      seed: 3,
      explorationWeight: 0,
    });
    const sorted = [...created.plan.entries].sort((a, b) => a.order - b.order);
    const joinIndex = sorted.findIndex(
      (entry, i) =>
        entry.transitionToNext != null &&
        (entry.transitionToNext.type === "phrase_mix" ||
          entry.transitionToNext.type === "bass_swap") &&
        i + 1 < sorted.length &&
        lowIds.has(entry.trackId) &&
        highIds.has(sorted[i + 1]!.trackId),
    );
    // An ascending-energy plan over this pool contains a Low→High aligned
    // join; its windows were chosen OUTSIDE the conflicting region, so the
    // aligned templates are feasible there.
    expect(joinIndex).toBeGreaterThanOrEqual(0);
    const outgoing = sorted[joinIndex]!;
    const transition = outgoing.transitionToNext!;

    const before = await catalog.service.compareTransitionVariants({
      setPlanId: created.plan.id,
      transitionId: transition.id,
    });
    expect(before.context.source).toBe("saved-join");
    expect(before.context.loudness).toBe("identical-gain-staging");
    // R14: one frozen comparison context identity spans every variant —
    // stable across a second comparison of the same join under an
    // unchanged plan, and distinct per join.
    expect(before.context.identity).toMatch(/^[0-9a-f]{64}$/);
    const again = await catalog.service.compareTransitionVariants({
      setPlanId: created.plan.id,
      transitionId: transition.id,
    });
    expect(again.context.identity).toBe(before.context.identity);
    const beforePhrase = before.variants.find((v) => v.template === "phrase_mix")!;
    expect(beforePhrase.feasible).toBe(true);

    // Manually move the saved join into the conflicting region (R14
    // acceptance: "a manually edited join"). applyTransition preserves the
    // stored windows through buildEntries' prior-entry honors.
    const overlapMs = Math.round(16 * barMs); // 16 bars at 174
    const conflictStart = Math.round(52 * barMs); // bar 52: region start
    catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      applyTransition: {
        entryId: outgoing.id,
        type: "phrase_mix",
        durationMs: overlapMs,
        outgoingPlaybackRate: 1,
        incomingPlaybackRate: 1,
        outgoingSourceStartMs: 0,
        outgoingSourceEndMs: conflictStart + overlapMs,
        incomingSourceStartMs: conflictStart,
        incomingSourceEndMs: 200_000,
        parameters: { barCount: 16, targetBpm: 174 },
      },
    });

    const after = await catalog.service.compareTransitionVariants({
      setPlanId: created.plan.id,
      transitionId: transition.id,
    });
    // The comparison context is the saved join, labeled with its exact
    // coordinates: overlap start at bar 52 on both sides, 16 bars.
    expect(after.context.source).toBe("saved-join");
    expect(after.context.outgoingMixOutMs).toBeCloseTo(conflictStart, -2);
    expect(after.context.incomingMixInMs).toBeCloseTo(conflictStart, -2);
    expect(after.context.barCount).toBe(16);
    expect(after.context.rates).toEqual({ outgoing: 1, incoming: 1 });
    // Feasibility follows the SAVED windows: both aligned templates now
    // carry the structural blocker a fresh proposal would have dodged.
    const afterPhrase = after.variants.find((v) => v.template === "phrase_mix")!;
    expect(afterPhrase.feasible).toBe(false);
    expect(afterPhrase.blockers.join(" ")).toMatch(/Structural groove conflict/);
    const afterBass = after.variants.find((v) => v.template === "bass_swap")!;
    expect(afterBass.feasible).toBe(false);
    // Crossfade has no groove gate and stays feasible on the same join.
    const afterFade = after.variants.find((v) => v.template === "crossfade")!;
    expect(afterFade.feasible).toBe(true);
  });
});

describe("L01 gain provenance (19 October incident)", () => {
  it("a replacement cannot inherit the replaced track's derived gain", () => {
    // Incident reproduction: Delete carried a derived -0.1 dB against the
    // set median. Replacing Delete with Feel Love Again (-6.0 LUFS,
    // +1.9 dBTP) must NOT carry that gain over � the fresh policy call
    // returns -1.9 dB (true-peak headroom), exactly the correction the
    // investigation computed.
    const catalog = runtime();
    const deleteId = seedTrack(catalog, {
      title: "Delete",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const bravoId = seedTrack(catalog, {
      title: "Love You So",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
    });
    stubDescriptors(catalog, deleteId, { energy: 0.7 }, { bpm: 174, integratedLufs: -4.0 });
    stubDescriptors(catalog, bravoId, { energy: 0.7 }, { bpm: 174, integratedLufs: -4.2 });
    const created = createPlan(catalog, {
      name: "Incident set",
      targetDurationMs: 300_000,
      startTrackId: deleteId,
      endTrackId: bravoId,
      seed: 1,
    });
    // Median(-4.0, -4.2) = -4.1: Delete's derived gain is the incident's
    // infamous -0.1 dB, and it is marked derived (never a pin).
    expect(created.plan.entries[0]!.gainDb).toBe(-0.1);
    expect(created.plan.entries[0]!.gainSource).toBe("derived");
    expect(created.plan.entries[0]!.gainTrackId).toBe(deleteId);
    // The replacement track joins the catalog AFTER planning.
    const feelId = seedTrack(catalog, {
      title: "Feel Love Again",
      artist: "C",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    stubDescriptors(catalog, feelId, { energy: 0.7 }, { bpm: 174, integratedLufs: -6.0 });
    catalog.analyses.upsert({
      ...catalog.analyses.findByTrackId(feelId)!,
      truePeakDb: 1.9,
    });
    const replaced = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      replaceTrack: { entryId: created.plan.entries[0]!.id, trackId: feelId },
    });
    const entry = replaced.plan.entries[0]!;
    expect(entry.trackId).toBe(feelId);
    // New median(-6.0, -4.2) = -5.1: desired +0.9 dB, capped by the
    // +1.9 dBTP source peak to -1.9 dB. The inherited -0.1 dB is gone.
    expect(entry.gainDb).toBe(-1.9);
    expect(entry.gainSource).toBe("derived");
    expect(entry.gainTrackId).toBe(feelId);
    expect(entry.gainPolicy).toBe(1);
    expect(entry.transitionToNext?.parameters.levelMatchWarning).toBe("true-peak-headroom");
    // The untouched neighbor re-derived against the new median.
    expect(replaced.plan.entries[1]!.gainDb).toBe(-0.9);
    expect(replaced.plan.entries[1]!.gainTrackId).toBe(bravoId);
  });

  it("entry, contract and manifest read one resolved gain value", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "One",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "Two",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
    });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174, integratedLufs: -9 });
    stubDescriptors(catalog, b, { energy: 0.7 }, { bpm: 174, integratedLufs: -11 });
    const created = createPlan(catalog, {
      name: "Contract gains",
      targetDurationMs: 300_000,
      startTrackId: a,
      endTrackId: b,
      seed: 1,
    });
    const entry = created.plan.entries[0]!;
    const contract = entry.transitionToNext?.parameters.resolvedJoin as
      | { gain: { gainDb: number; source: string; policyVersion?: number; trackId?: string } }
      | undefined;
    expect(contract).toBeDefined();
    // One decision, four representations: the entry, the stamped contract,
    // the frozen request (a clone of these entries) and the manifest
    // (segments read entry.gainDb) all carry the same number.
    expect(contract!.gain.gainDb).toBe(entry.gainDb);
    expect(contract!.gain.source).toBe("derived");
    expect(contract!.gain.policyVersion).toBe(1);
    expect(contract!.gain.trackId).toBe(entry.trackId);
    // A pin updates the entry AND invalidates the stale contract in the
    // same transaction � the contract cannot disagree with the entry.
    const pinned = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      setGain: { entryId: entry.id, gainDb: -1.5 },
    });
    const pinnedEntry = pinned.plan.entries[0]!;
    expect(pinnedEntry.gainDb).toBe(-1.5);
    expect(pinnedEntry.gainSource).toBe("pinned");
    const restamped = pinnedEntry.transitionToNext?.parameters.resolvedJoin as
      { gain: { gainDb: number; source: string } } | undefined;
    if (restamped) {
      expect(restamped.gain.gainDb).toBe(-1.5);
      expect(restamped.gain.source).toBe("pinned");
    }
  });

  it("reports the actual conflict for infeasible pins instead of clamping", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Hot",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "Cold",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
    });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174, integratedLufs: -8 });
    stubDescriptors(catalog, b, { energy: 0.7 }, { bpm: 174, integratedLufs: -16 });
    catalog.analyses.upsert({ ...catalog.analyses.findByTrackId(a)!, truePeakDb: -1.5 });
    const created = createPlan(catalog, {
      name: "Conflicts",
      targetDurationMs: 300_000,
      startTrackId: a,
      endTrackId: b,
      seed: 1,
    });
    // A boost pin that pushes the source peak over the ceiling.
    const pinned = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      setGain: { entryId: created.plan.entries[0]!.id, gainDb: 3 },
    });
    expect(pinned.plan.entries[0]!.gainDb).toBe(3);
    const warnings = pinned.validation.warnings.map((issue) => `${issue.code}: ${issue.message}`);
    expect(warnings.join("\n")).toMatch(/PINNED_GAIN_PEAK_CONFLICT/);
    expect(warnings.join("\n")).toMatch(/1\.50 dBFS/);
    // A pin that opens a severe planned step against the neighbor.
    const steppy = catalog.service.updateSetPlan({
      setPlanId: created.plan.id,
      setGain: { entryId: created.plan.entries[1]!.id, gainDb: -5 },
    });
    const stepWarnings = steppy.validation.warnings
      .map((issue) => `${issue.code}: ${issue.message}`)
      .join("\n");
    expect(stepWarnings).toMatch(/PINNED_GAIN_STEP_CONFLICT/);
    // Out-of-bounds pins are rejected with the actual bounds.
    expect(() =>
      catalog.service.updateSetPlan({
        setPlanId: created.plan.id,
        setGain: { entryId: created.plan.entries[0]!.id, gainDb: -6.5 },
      }),
    ).toThrow(/level-match gain bounds/);
  });

  it("re-derives legacy unmarked gains on edit but freezes them for replay", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, { title: "L1", artist: "A", bpm: 174, camelot: "11A", energy: 6 });
    const b = seedTrack(catalog, { title: "L2", artist: "B", bpm: 174, camelot: "12A", energy: 6 });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174, integratedLufs: -9 });
    stubDescriptors(catalog, b, { energy: 0.7 }, { bpm: 174, integratedLufs: -11 });
    const created = createPlan(catalog, {
      name: "Legacy",
      targetDurationMs: 300_000,
      startTrackId: a,
      endTrackId: b,
      seed: 1,
    });
    // Strip provenance: a plan exactly as stored before L01.
    const legacy = {
      ...created.plan,
      entries: created.plan.entries.map((entry) => ({
        ...entry,
        gainSource: undefined,
        gainTrackId: undefined,
        gainPolicy: undefined,
      })),
    };
    catalog.setPlans.save(legacy, 1, created.explanation);
    const stored = catalog.service.getSetPlan(legacy.id);
    expect(stored.entries[0]!.gainSource).toBeUndefined();
    // A no-op rename edit re-derives every derived gain (same values �
    // deterministic policy, same inputs) and stamps provenance.
    const renamed = catalog.service.updateSetPlan({ setPlanId: legacy.id, name: "Legacy 2" });
    for (const [index, entry] of renamed.plan.entries.entries()) {
      expect(entry.gainDb).toBe(created.plan.entries[index]!.gainDb);
      expect(entry.gainSource).toBe("derived");
    }
  });
});

describe("L04 sequence solver in plan creation (19 October incident)", () => {
  function storeConstantSeries(
    catalog: ReturnType<typeof runtime>,
    trackId: string,
    lufs: number,
  ): void {
    const hopMs = 100;
    const frames = 1_500; // 150 s of source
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
  }

  it("adjusts derived gains after candidate placement to meet the join budget", () => {
    // Both tracks store equal INTEGRATED summaries (-10 LUFS), so the
    // legacy level-match derives 0/0 — but their stored SERIES show the
    // incoming plays 4 LU quieter locally. The old policy shipped a
    // -4 LU handover; the sequence solver closes it to within the
    // budget as part of plan creation.
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Loud local",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "Quiet local",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
    });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    stubDescriptors(catalog, b, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    storeConstantSeries(catalog, a, -10);
    storeConstantSeries(catalog, b, -14);
    const created = createPlan(catalog, {
      name: "Chain solved",
      targetDurationMs: 240_000,
      startTrackId: a,
      endTrackId: b,
      seed: 1,
    });
    const gains = created.plan.entries.map((entry) => entry.gainDb);
    // NOT the naive 0/0: the chain moved.
    expect(gains[0]).toBeLessThan(0);
    expect(gains[1]).toBeGreaterThan(0);
    // Predicted step over the stored series stays inside the budget.
    const step = -14 + gains[1]! - (-10 + gains[0]!);
    expect(Math.abs(step)).toBeLessThanOrEqual(2.01);
    for (const entry of created.plan.entries) {
      expect(entry.gainSource).toBe("derived");
      expect(entry.gainPolicy).toBe(1);
    }
  });

  it("keeps unknown-evidence plans byte-identical to the level-match derivation", () => {
    // No stored series: the solver must not invent anchors — the created
    // plan's gains equal the plain level-match values (0/0 here).
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Plain A",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "Plain B",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
    });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    stubDescriptors(catalog, b, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    const created = createPlan(catalog, {
      name: "No series",
      targetDurationMs: 240_000,
      startTrackId: a,
      endTrackId: b,
      seed: 1,
    });
    expect(created.plan.entries.map((entry) => entry.gainDb)).toEqual([0, 0]);
  });

  it("freezes the predicted loudness profile into the resolved-join contract (L03)", () => {
    // With stored series, the stamped contract carries its PREDICTED
    // profile: the join-local ungained difference, the predicted
    // endpoint step under the RESOLVED gains (the solver's), the
    // verdict, and the measurement identity (source identities and
    // content hashes) — everything a render-side check needs to compare
    // predicted vs measured WITHOUT touching the live catalog.
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Freeze A",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "Freeze B",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
    });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    stubDescriptors(catalog, b, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    storeConstantSeries(catalog, a, -10);
    storeConstantSeries(catalog, b, -14);
    const created = createPlan(catalog, {
      name: "Frozen profile",
      targetDurationMs: 240_000,
      startTrackId: a,
      endTrackId: b,
      seed: 1,
    });
    const parameters = created.plan.entries[0]!.transitionToNext!.parameters as Record<
      string,
      unknown
    >;
    const contract = parameters.resolvedJoin as
      | {
          loudness?: {
            policyVersion: number;
            ungainedDifferenceLu: number | null;
            predictedEndpointStepLu: number | null;
            endpointVerdict: { status: string };
            measurement: {
              outgoingContentHash: string | null;
              incomingContentHash: string | null;
            };
          } | null;
        }
      | undefined;
    expect(contract).toBeDefined();
    expect(contract!.loudness).toBeDefined();
    const loudness = contract!.loudness!;
    expect(loudness.policyVersion).toBe(2);
    expect(loudness.ungainedDifferenceLu).toBeCloseTo(-4, 1);
    // Under the solver-adjusted gains the predicted step is within the
    // budget — the frozen prediction and the entry gains are one
    // decision.
    expect(loudness.predictedEndpointStepLu).not.toBeNull();
    expect(Math.abs(loudness.predictedEndpointStepLu!)).toBeLessThanOrEqual(2.01);
    expect(loudness.endpointVerdict.status).toBe("pass");
    expect(loudness.measurement.outgoingContentHash).toBe(`${a}-hash`);
    expect(loudness.measurement.incomingContentHash).toBe(`${b}-hash`);
  });

  it("checks the placed overlap under solved gains rather than vetoing a provisional pair estimate", () => {
    const catalog = runtime();
    const tracks = ["A", "B"].map((name) => {
      const id = seedTrack(catalog, { title: name, artist: name, bpm: 160, camelot: "8A" });
      stubDescriptors(catalog, id, {}, { bpm: 160, integratedLufs: -9 });
      storeConstantSeries(catalog, id, -9);
      return catalog.repository.findById(id)!;
    });
    const created = catalog.service.createSetPlan({
      name: "Placed geometry",
      startTrackId: tracks[0]!.id,
      endTrackId: tracks[1]!.id,
      targetDurationMs: 270_000,
      qualityPolicy: "strict",
    });
    const entries = created.plan.entries;
    const transition = entries[0]!.transitionToNext!;
    const profile = catalog.service.getSetPlanLoudnessProfiles(created.plan.id).joins[0]!.profile;
    const solo = profile.regions.incomingSolo.region;
    expect(solo.endMs - solo.startMs).toBeCloseTo(8 * 1500, 0);
    const analyses = new Map(tracks.map((t) => [t.id, catalog.service.toTimeline(t)!]));
    const curves = new Map(
      tracks.map((t) => [t.id, constantSeries(-9, { durationMs: t.durationMs, firstFrameMs: 0 })]),
    );
    const check = makeSelectionQualityCheck({
      qualityPolicy: "strict",
      compiled: compilePlanningConstraints([]),
      recipeLookup: { listForPair: () => [] },
      spacing: 1,
      analyses,
      rebuildEntriesOrNull: () => entries,
      loudnessSeries: (id) => curves.get(id) ?? null,
    });
    transition.parameters.combinedOverlapExcursionLu = -3.5;
    expect(check(tracks)).toBeNull();
    transition.parameters.combinedOverlapExcursionLu = 0;
    for (const [i, overlap] of [
      profile.regions.outgoingOverlap,
      profile.regions.incomingOverlap,
    ].entries()) {
      curves.set(
        tracks[i]!.id,
        constantSeries(-9, {
          durationMs: tracks[i]!.durationMs,
          firstFrameMs: 0,
          segments: [
            { fromMs: overlap.region.startMs, lufs: -20 },
            { fromMs: overlap.region.endMs, lufs: -9 },
          ],
        }),
      );
    }
    expect(check(tracks)).toBe("OVERLAP_EXCURSION");
  });

  it("leaves the contract's loudness block absent without stored series (unknown stays unknown)", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "NoSeries A",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "NoSeries B",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
    });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    stubDescriptors(catalog, b, { energy: 0.7 }, { bpm: 174, integratedLufs: -12 });
    const created = createPlan(catalog, {
      name: "No frozen profile",
      targetDurationMs: 240_000,
      startTrackId: a,
      endTrackId: b,
      seed: 1,
    });
    const parameters = created.plan.entries[0]!.transitionToNext!.parameters as Record<
      string,
      unknown
    >;
    const contract = parameters.resolvedJoin as { loudness?: unknown } | undefined;
    expect(contract).toBeDefined();
    expect(contract!.loudness).toBeUndefined();
  });

  it("preserves resolvedJoin and updates contract gain + predicted loudness when the sequence solver adjusts gains", () => {
    // Track A has body median -10 LUFS (matching track B's -10 LUFS so
    // buildEntries derives 0/0), EXCEPT A's outgoing solo tail jumps to
    // -5 LUFS (5 LU hotter than B's incoming solo). The sequence solver
    // MUST change gains after buildEntries — and must keep resolvedJoin
    // stamped (so planner alignment stays pinned) with the NEW gain and
    // NEW predictedEndpointStepLu, rather than stripping it.
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Hot tail A",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "Steady B",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
    });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    stubDescriptors(catalog, b, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    const hopMs = 100;
    const frames = 1_500; // 150 s
    // First 80 s at -10 (so whole-series median is -10, matching B's -10
    // so buildEntries derives 0/0), remaining 70 s (including outgoing solo)
    // at -5 (5 LU hotter than B's incoming solo).
    const hotTail = Array.from({ length: frames }, (_, idx) => (idx * hopMs >= 80_000 ? -5 : -10));
    catalog.analyses.saveLoudness(a, {
      hopMs,
      sourceIdentity: "ebur128/peak=true@test",
      shortTermLufs: hotTail,
      momentaryLufs: hotTail.map(() => null),
      coverage: 1,
      medianShortTermLufs: -10,
      p10ShortTermLufs: -10,
      p90ShortTermLufs: -5,
      integratedLufs: -10,
      truePeakDb: -3,
      contentHash: `${a}-hash`,
      firstFrameMs: 0,
      sourceDurationMs: frames * hopMs,
      meterVersion: "test",
      measuredAt: new Date(0).toISOString(),
    });
    storeConstantSeries(catalog, b, -10);
    // Keep B's stored series long enough to match A.
    const created = createPlan(catalog, {
      name: "Solver preserves contract",
      targetDurationMs: 240_000,
      startTrackId: a,
      endTrackId: b,
      seed: 1,
    });
    const out = created.plan.entries[0]!;
    const inc = created.plan.entries[1]!;
    // Solver actually moved gains away from the naive 0/0.
    expect(out.gainDb !== 0 || inc.gainDb !== 0).toBe(true);
    const params = out.transitionToNext!.parameters as Record<string, unknown>;
    const contract = params.resolvedJoin as
      | {
          gain: { gainDb: number; source: string };
          loudness?: {
            ungainedDifferenceLu: number | null;
            predictedEndpointStepLu: number | null;
            endpointVerdict: { status: string };
          } | null;
        }
      | undefined;
    expect(contract).toBeDefined();
    expect(contract!.gain.gainDb).toBe(out.gainDb);
    expect(contract!.loudness).toBeDefined();
    expect(contract!.loudness!.endpointVerdict.status).toBe("pass");
    expect(Math.abs(contract!.loudness!.predictedEndpointStepLu!)).toBeLessThanOrEqual(2);
  });

  it("solvePlanSequenceGains(apply: true) updates resolvedJoin gain and predicted loudness to match entry gains", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Apply A",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    const b = seedTrack(catalog, {
      title: "Apply B",
      artist: "B",
      bpm: 174,
      camelot: "12A",
      energy: 6,
    });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    stubDescriptors(catalog, b, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    // Create plan WITHOUT stored series first (so buildEntries stamps 0/0
    // with no loudness block), then store series and call solvePlanSequenceGains.
    const created = createPlan(catalog, {
      name: "Post-backfill solve",
      targetDurationMs: 240_000,
      startTrackId: a,
      endTrackId: b,
      seed: 1,
    });
    storeConstantSeries(catalog, a, -8);
    storeConstantSeries(catalog, b, -13);
    const solved = catalog.service.solvePlanSequenceGains(created.plan.id, { apply: true });
    expect(solved.status).toBe("solved");
    expect(solved.applied).toBe(true);
    const reloaded = catalog.service.getSetPlan(created.plan.id);
    const out = reloaded.entries[0]!;
    const params = out.transitionToNext!.parameters as Record<string, unknown>;
    const contract = params.resolvedJoin as
      | {
          gain: { gainDb: number };
          loudness?: {
            predictedEndpointStepLu: number | null;
            endpointVerdict: { status: string };
          };
        }
      | undefined;
    expect(contract).toBeDefined();
    expect(contract!.gain.gainDb).toBe(out.gainDb);
    expect(contract!.loudness).toBeDefined();
    expect(contract!.loudness!.endpointVerdict.status).toBe("pass");
    expect(Math.abs(contract!.loudness!.predictedEndpointStepLu!)).toBeLessThanOrEqual(2);
  });

  it("reads scalar loudness summary in toTimeline and ignores stale content_hash rows (P0.4)", () => {
    const catalog = runtime();
    const a = seedTrack(catalog, {
      title: "Freshness A",
      artist: "A",
      bpm: 174,
      camelot: "11A",
      energy: 6,
    });
    stubDescriptors(catalog, a, { energy: 0.7 }, { bpm: 174, integratedLufs: -10 });
    storeConstantSeries(catalog, a, -6);

    const getLoudnessSpy = vi.spyOn(catalog.analyses, "getLoudness");
    const track = catalog.repository.findById(a)!;
    // Weak/absent DSP stage hash -> loudness summary is accepted without
    // reading the full JSON frame arrays.
    const fresh = catalog.service.toTimeline(track);
    expect(fresh?.bodyShortTermLufs).toBe(-6);
    expect(getLoudnessSpy).not.toHaveBeenCalled();

    // Once DSP records a strong contentHash that disagrees with the stored
    // loudness row's contentHash, toTimeline ignores the stale summary.
    catalog.analyses.setStage(a, "dsp", {
      state: "succeeded",
      fingerprint: track.fileFingerprint,
      identity: "3.13.0",
      reason: null,
      contentHash: "newer-file-sha256",
    });
    const stale = catalog.service.toTimeline(track);
    expect(stale?.bodyShortTermLufs).toBeNull();
    expect(catalog.service.loudnessSeriesFor(a)).toBeNull();
    getLoudnessSpy.mockClear();

    // Matching DSP contentHash restores acceptance.
    catalog.analyses.setStage(a, "dsp", {
      state: "succeeded",
      fingerprint: track.fileFingerprint,
      identity: "3.13.0",
      reason: null,
      contentHash: `${a}-hash`,
    });
    const matched = catalog.service.toTimeline(track);
    expect(matched?.bodyShortTermLufs).toBe(-6);
    expect(getLoudnessSpy).not.toHaveBeenCalled();
    expect(catalog.service.loudnessSeriesFor(a)?.medianShortTermLufs).toBe(-6);
  });
});
