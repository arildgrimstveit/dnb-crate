import { describe, expect, it } from "vitest";
import { storedGridFromEvidence, type SetPlanV1, type Track } from "@dnb-crate/domain";

import { predictJoinResidualMs } from "../src/planning/predicted-residual.ts";
import { reportSetPlanQuality } from "../src/planning/quality.ts";
import { makeSelectionQualityCheck } from "../src/planning/selection.ts";
import { compilePlanningConstraints } from "../src/planning/constraints.ts";
import type { TimelineAnalysis } from "../src/planning/timeline.ts";

function beatGrid(bpm: number, count: number, offsetMs = 0): number[] {
  const beatMs = 60_000 / bpm;
  return Array.from({ length: count }, (_, i) => Math.round(offsetMs + i * beatMs));
}

describe("W2.1 pre-render predicted residual gate", () => {
  it("matches render:check storedGridFromEvidence within 1 ms on aligned and shifted joins", () => {
    const outBeats = beatGrid(174, 400, 0);
    const inBeatsAligned = beatGrid(174, 400, 0);
    const inBeatsShifted = beatGrid(174, 400, 60);

    const aligned = predictJoinResidualMs({
      outgoingBeatsMs: outBeats,
      incomingBeatsMs: inBeatsAligned,
      outgoingSourceStartMs: 0,
      outgoingSourceEndMs: 120_000,
      incomingSourceStartMs: 0,
      incomingSourceEndMs: 120_000,
      overlapMs: 22_069,
      outgoingRate: 1,
      incomingRate: 1,
      downbeatOffsetMs: 0,
      alignmentPeriodMs: (4 * 60_000) / 174,
      onsetLockBeats: null,
    });
    expect(aligned.source).toBe("stored-beats");
    expect(aligned.residualMs).toBe(0);

    const shifted = predictJoinResidualMs({
      outgoingBeatsMs: outBeats,
      incomingBeatsMs: inBeatsShifted,
      outgoingSourceStartMs: 0,
      outgoingSourceEndMs: 120_000,
      incomingSourceStartMs: 0,
      incomingSourceEndMs: 120_000,
      overlapMs: 22_069,
      outgoingRate: 1,
      incomingRate: 1,
      downbeatOffsetMs: 0,
      alignmentPeriodMs: (4 * 60_000) / 174,
      onsetLockBeats: null,
    });
    const checker = storedGridFromEvidence(
      { outgoingBeatsMs: outBeats, incomingBeatsMs: inBeatsShifted },
      120_000 - 22_069,
      0,
      1,
      1,
      0,
      (4 * 60_000) / 174,
      null,
    );
    expect(shifted.residualMs).not.toBeNull();
    expect(Math.abs(shifted.residualMs!)).toBeGreaterThan(40);
    expect(Math.abs(shifted.residualMs! - checker.residualMs!)).toBeLessThanOrEqual(1);
  });

  it("rejects joins predicting > 40 ms inside strict selection (PREDICTED_RESIDUAL)", () => {
    const trackA = {
      id: "a",
      title: "Track A",
      artist: "Artist A",
      camelotKey: "11A",
      musicalKey: "F#m",
      keySource: "manual",
      durationMs: 200_000,
    } as Track;
    const trackB = {
      id: "b",
      title: "Track B",
      artist: "Artist B",
      camelotKey: "11A",
      musicalKey: "F#m",
      keySource: "manual",
      durationMs: 200_000,
    } as Track;
    const check = makeSelectionQualityCheck({
      qualityPolicy: "strict",
      compiled: compilePlanningConstraints([], {}),
      recipeLookup: { listForPair: () => [] },
      analyses: new Map([
        ["a", { gridOk: true, keyConfidence: 0.9 } as unknown as TimelineAnalysis],
        ["b", { gridOk: true, keyConfidence: 0.9 } as unknown as TimelineAnalysis],
      ]),
      spacing: 1,
      rebuildEntriesOrNull: () => [
        {
          id: "e1",
          trackId: "a",
          order: 0,
          sourceStartMs: 0,
          sourceEndMs: 180_000,
          timelineStartMs: 0,
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: {
            id: "t1",
            type: "phrase_mix",
            durationMs: 22_069,
            outgoingCuePointId: null,
            incomingCuePointId: null,
            parameters: { predictedResidualMs: 60, predictedResidualSource: "stored-beats" },
          },
        },
        {
          id: "e2",
          trackId: "b",
          order: 1,
          sourceStartMs: 0,
          sourceEndMs: 180_000,
          timelineStartMs: 157_931,
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: null,
        },
      ],
    });
    expect(check([trackA, trackB])).toBe("PREDICTED_RESIDUAL");
  });

  it("flags JOIN_PREDICTED_RESIDUAL in strict quality reports when a join predicts > 40 ms", () => {
    const trackA = {
      id: "a",
      title: "Track A",
      artist: "Artist A",
      camelotKey: "11A",
      musicalKey: "F#m",
      keySource: "manual",
      durationMs: 200_000,
    } as Track;
    const trackB = {
      id: "b",
      title: "Track B",
      artist: "Artist B",
      camelotKey: "11A",
      musicalKey: "F#m",
      keySource: "manual",
      durationMs: 200_000,
    } as Track;
    const plan: SetPlanV1 = {
      schemaVersion: 1,
      id: "plan-1",
      name: "Residual check",
      targetDurationMs: 340_000,
      targetBpm: 174,
      requestedArc: [{ atFraction: 0, targetEnergy: 6 }],
      qualityPolicy: "strict",
      entries: [
        {
          id: "e1",
          trackId: "a",
          order: 0,
          sourceStartMs: 0,
          sourceEndMs: 180_000,
          timelineStartMs: 0,
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: {
            id: "t1",
            type: "phrase_mix",
            durationMs: 22_069,
            outgoingCuePointId: null,
            incomingCuePointId: null,
            parameters: { predictedResidualMs: -80, predictedResidualSource: "stored-beats" },
          },
        },
        {
          id: "e2",
          trackId: "b",
          order: 1,
          sourceStartMs: 0,
          sourceEndMs: 180_000,
          timelineStartMs: 157_931,
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: null,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const report = reportSetPlanQuality({
      plan,
      tracksById: new Map([
        ["a", trackA],
        ["b", trackB],
      ]),
      validation: {
        valid: true,
        errors: [],
        warnings: [],
        diagnostics: { durationMs: 337_931, durationDeltaMs: -2_069, energyByEntry: [] },
      },
      evidenceByTrackId: new Map([
        [
          "a",
          {
            musicalKey: "F#m",
            camelotKey: "11A",
            keyConfidence: 0.9,
            keySource: "manual",
            keyAnalyzerName: null,
            gridOk: true,
            gridEngine: "dnb-crate-dsp",
            nativeBpm: 174,
          },
        ],
        [
          "b",
          {
            musicalKey: "F#m",
            camelotKey: "11A",
            keyConfidence: 0.9,
            keySource: "manual",
            keyAnalyzerName: null,
            gridOk: true,
            gridEngine: "dnb-crate-dsp",
            nativeBpm: 174,
          },
        ],
      ]),
    });
    expect(report.joins[0]?.predictedResidualMs).toBe(-80);
    expect(report.joins[0]?.predictedResidualIssue).toBe(true);
    expect(report.partialReasons).toContain("JOIN_PREDICTED_RESIDUAL");
    expect(report.qualityChecksPassed).toBe(false);
    expect(report.readyForAudition).toBe(false);
  });
});
