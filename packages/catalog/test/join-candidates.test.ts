import { describe, expect, it } from "vitest";

import {
  PLANNER_JOIN_MAX_BAKES,
  pairLoudnessFeasible,
  predictCombinedOverlapExcursionLu,
  selectBestJoinCandidate,
  type JoinCandidateTrack,
} from "../src/planning/join-candidates.ts";
import { constantSeries } from "../src/planning/loudness-profile.ts";
import { rebuildPlanWithExcludedJoinCandidate } from "../src/planning/join-repair.ts";
import { buildEntries, type TimelineTrack } from "../src/planning/timeline.ts";
import type { CatalogService } from "../src/service.ts";

const BAR_MS = (4 * 60_000) / 174;

function makeTrack(
  id: string,
  opts?: { beatOffsetMs?: number; dropBar?: number },
): JoinCandidateTrack {
  const bars = 160;
  const durationMs = Math.round(bars * BAR_MS);
  const dropBar = opts?.dropBar ?? 32;
  const beatOffset = opts?.beatOffsetMs ?? 0;
  const beatMs = BAR_MS / 4;
  return {
    id,
    durationMs,
    bpm: 174,
    analysis: {
      bpm: 174,
      canonicalBpm: 174,
      audioStartMs: 0,
      audioEndMs: durationMs,
      downbeatConfidence: 0.95,
      downbeatTimesMs: Array.from({ length: bars }, (_, b) => Math.round(beatOffset + b * BAR_MS)),
      beatTimesMs: Array.from({ length: bars * 4 }, (_, b) => Math.round(beatOffset + b * beatMs)),
      truePeakDb: -1,
      sections: [
        {
          type: "intro",
          startMs: 0,
          endMs: Math.round(dropBar * BAR_MS),
          startBar: 0,
          endBar: dropBar,
          confidence: 0.9,
          sectionEnergy: 0.4,
        },
        {
          type: "drop",
          startMs: Math.round(dropBar * BAR_MS),
          endMs: Math.round(128 * BAR_MS),
          startBar: dropBar,
          endBar: 128,
          confidence: 0.95,
          sectionEnergy: 0.9,
        },
        {
          type: "outro",
          startMs: Math.round(128 * BAR_MS),
          endMs: durationMs,
          startBar: 128,
          endBar: bars,
          confidence: 0.9,
          sectionEnergy: 0.4,
        },
      ],
      bars: {
        rms: Array.from({ length: bars }, () => 0.6),
      },
    },
  };
}

describe("W2.3 joint candidate join search", () => {
  it("moves the audible source edges when repairing a saved candidate window", () => {
    const tracks = ["A", "B"].map((id) => {
      const t = makeTrack(id);
      return {
        ...t,
        energy: 6,
        camelotKey: "8A",
        fileFingerprint: id,
        analysis: { ...t.analysis, gridOk: true },
      } as TimelineTrack;
    });
    const entries = buildEntries(tracks);
    const plan = { id: "test", entries, targetBpm: null };
    const service = {
      setPlans: { findById: () => ({ plan, seed: 1 }), save: () => {} },
      repository: { findById: (id: string) => tracks.find((t) => t.id === id) },
      toTimeline: (t: TimelineTrack) => t.analysis,
      recipeLookupFor: () => null,
      loudnessSeriesFor: () => null,
      applySequenceGainsToPlanEntries: (list: typeof entries) => list,
    } as unknown as CatalogService;
    const firstKey = entries[0]!.transitionToNext!.parameters.candidateChosenKey;
    if (typeof firstKey !== "string") throw new Error("Expected a placed candidate window");
    const excluded = new Set([firstKey]);
    const expected = buildEntries(tracks, undefined, undefined, {
      excludeCandidateKeysByPair: new Map([["A->B", excluded]]),
    });
    const edges = (list: typeof entries) => [list[0]!.sourceEndMs, list[1]!.sourceStartMs];
    expect(edges(expected)).not.toEqual(edges(entries));
    const repaired = rebuildPlanWithExcludedJoinCandidate(service, plan.id, 0, excluded)!;
    expect(edges(repaired.plan.entries)).toEqual(edges(expected));
    expect(repaired.plan.entries.map((e) => e.id)).toEqual(entries.map((e) => e.id));
  });

  it("evaluates pair loudness feasibility respecting peak ceilings and gain bounds", () => {
    const feasible = pairLoudnessFeasible({
      outgoingSoloLufs: -6.0,
      incomingSoloLufs: -9.3,
      outgoingTruePeakDb: 1.9,
      incomingTruePeakDb: 3.3,
    });
    expect(feasible?.feasible).toBe(true);
    expect(Math.abs(feasible!.bestStepLu)).toBeLessThanOrEqual(2);

    // 10 LU gap with hot incoming peak: cannot close within [-6, +3] dB + peak cap.
    const infeasible = pairLoudnessFeasible({
      outgoingSoloLufs: -5.0,
      incomingSoloLufs: -15.0,
      outgoingTruePeakDb: 0,
      incomingTruePeakDb: 3.0,
    });
    expect(infeasible?.feasible).toBe(false);

    expect(
      pairLoudnessFeasible({
        outgoingSoloLufs: null,
        incomingSoloLufs: -9,
        outgoingTruePeakDb: null,
        incomingTruePeakDb: null,
      }),
    ).toBeNull();
  });

  it("distinguishes a real dual-deck overlap hole from a quiet incoming intro under a strong outgoing deck", () => {
    const dur = Math.round(160 * BAR_MS);
    const outStrong = constantSeries(-8, { durationMs: dur, firstFrameMs: 0 });
    // Incoming intro is quiet (-18) during the first half of overlap, then full (-8).
    const inQuietIntro = constantSeries(null, {
      durationMs: dur,
      firstFrameMs: 0,
      segments: [
        { fromMs: 0, lufs: -18 },
        { fromMs: Math.round(16 * BAR_MS), lufs: -8 },
      ],
    });
    const noFalseHole = predictCombinedOverlapExcursionLu({
      outgoingSeries: outStrong,
      incomingSeries: inQuietIntro,
      outgoingOverlapStartMs: Math.round(96 * BAR_MS),
      outgoingOverlapEndMs: Math.round(128 * BAR_MS),
      incomingOverlapStartMs: 0,
      incomingOverlapEndMs: Math.round(32 * BAR_MS),
      barCount: 32,
      outgoingSoloLufs: -8,
      incomingSoloLufs: -8,
      outgoingGainDb: 0,
      incomingGainDb: 0,
    });
    expect(noFalseHole).toBe(0);

    // BOTH decks drop to -18 LUFS in bars 8..16 of the overlap: real -10 LU hole!
    const outHole = constantSeries(null, {
      durationMs: dur,
      firstFrameMs: 0,
      segments: [
        { fromMs: 0, lufs: -8 },
        { fromMs: Math.round(104 * BAR_MS), lufs: -18 },
        { fromMs: Math.round(112 * BAR_MS), lufs: -8 },
      ],
    });
    const inHole = constantSeries(null, {
      durationMs: dur,
      firstFrameMs: 0,
      segments: [
        { fromMs: 0, lufs: -8 },
        { fromMs: Math.round(8 * BAR_MS), lufs: -18 },
        { fromMs: Math.round(16 * BAR_MS), lufs: -8 },
      ],
    });
    const realHole = predictCombinedOverlapExcursionLu({
      outgoingSeries: outHole,
      incomingSeries: inHole,
      outgoingOverlapStartMs: Math.round(96 * BAR_MS),
      outgoingOverlapEndMs: Math.round(128 * BAR_MS),
      incomingOverlapStartMs: 0,
      incomingOverlapEndMs: Math.round(32 * BAR_MS),
      barCount: 32,
      outgoingSoloLufs: -8,
      incomingSoloLufs: -8,
      outgoingGainDb: 0,
      incomingGainDb: 0,
    });
    expect(realHole).not.toBeNull();
    expect(realHole!).toBeLessThan(-3);
  });

  it("avoids a 32-bar window with a mid-overlap hole by picking a clean 16-bar or active exit", () => {
    const out = makeTrack("out-hole");
    const inc = makeTrack("in-hole", { dropBar: 32 });
    const dur = out.durationMs;
    // Outgoing is full (-8) everywhere EXCEPT bars 128..144 (the first half
    // of a 32-bar outro exit) where it drops to -18.
    const outSeries = constantSeries(null, {
      durationMs: dur,
      firstFrameMs: 0,
      segments: [
        { fromMs: 0, lufs: -8 },
        { fromMs: Math.round(128 * BAR_MS), lufs: -18 },
        { fromMs: Math.round(144 * BAR_MS), lufs: -8 },
      ],
    });
    // Incoming intro bars 0..16 are ALSO -18, while bars 16..32 are full (-8).
    const inSeries = constantSeries(null, {
      durationMs: dur,
      firstFrameMs: 0,
      segments: [
        { fromMs: 0, lufs: -18 },
        { fromMs: Math.round(16 * BAR_MS), lufs: -8 },
      ],
    });

    const memo = new Map();
    const chosen = selectBestJoinCandidate(out, inc, {
      targetBpm: 174,
      outgoingRate: 1,
      incomingRate: 1,
      outgoingSeries: outSeries,
      incomingSeries: inSeries,
      seed: 101,
      memo,
    });
    expect(chosen.allHardGatesPassed).toBe(true);
    expect(chosen.diagnostics.baked).toBeLessThanOrEqual(PLANNER_JOIN_MAX_BAKES);
    expect(chosen.diagnostics.combinedOverlapExcursionLu).toBe(0);
    // Repeated call hits memo and returns identical window deterministically.
    const again = selectBestJoinCandidate(out, inc, {
      targetBpm: 174,
      outgoingRate: 1,
      incomingRate: 1,
      outgoingSeries: outSeries,
      incomingSeries: inSeries,
      seed: 101,
      memo,
    });
    expect(again).toBe(chosen);
  });

  it("models unity-sum 2-band bass handover and catches pre-handover bass-cut holes", () => {
    const dur = Math.round(32 * BAR_MS);
    const ovStart = Math.round(8 * BAR_MS);
    const ovEnd = Math.round(24 * BAR_MS);
    const steady = constantSeries(-8, { durationMs: dur, firstFrameMs: 0 });
    // Two steady -8 LUFS decks sum to exact 0.00 LU excursion across all 16 bars.
    expect(
      predictCombinedOverlapExcursionLu({
        outgoingSeries: steady,
        incomingSeries: steady,
        outgoingOverlapStartMs: ovStart,
        outgoingOverlapEndMs: ovEnd,
        incomingOverlapStartMs: ovStart,
        incomingOverlapEndMs: ovEnd,
        barCount: 16,
        outgoingSoloLufs: -8,
        incomingSoloLufs: -8,
        outgoingGainDb: 0,
        incomingGainDb: 0,
        lowHandoverFrac: 0.75,
      }),
    ).toBe(0);

    // Outgoing collapses to -19 LUFS at bar 10 (before lowHandoverFrac = 0.75)
    // while incoming is -9.5 LUFS with its low band still cut -> catches hole < -3 LU.
    const collapsingOut = constantSeries(null, {
      durationMs: dur,
      firstFrameMs: 0,
      segments: [
        { fromMs: 0, lufs: -8 },
        { fromMs: Math.round((8 + 9) * BAR_MS), lufs: -19 },
      ],
    });
    const slightlyQuietIn = constantSeries(null, {
      durationMs: dur,
      firstFrameMs: 0,
      segments: [
        { fromMs: 0, lufs: -9.5 },
        { fromMs: ovEnd, lufs: -8 },
      ],
    });
    const hole = predictCombinedOverlapExcursionLu({
      outgoingSeries: collapsingOut,
      incomingSeries: slightlyQuietIn,
      outgoingOverlapStartMs: ovStart,
      outgoingOverlapEndMs: ovEnd,
      incomingOverlapStartMs: ovStart,
      incomingOverlapEndMs: ovEnd,
      barCount: 16,
      outgoingSoloLufs: -8,
      incomingSoloLufs: -8,
      outgoingGainDb: 0,
      incomingGainDb: 0,
      lowHandoverFrac: 0.75,
    });
    expect(hole).not.toBeNull();
    expect(hole!).toBeLessThan(-3);
  });
});
