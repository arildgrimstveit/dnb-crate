import { describe, expect, it } from "vitest";
import type { SetPlanV1 } from "@dnb-crate/domain";

import { normalizePlanForComparison, planFingerprint } from "../src/planning/plan-fingerprint.ts";

function samplePlan(overrides?: Partial<SetPlanV1>): SetPlanV1 {
  return {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    name: "Plan A",
    targetDurationMs: 900_000,
    targetBpm: 174,
    requestedArc: [
      { atFraction: 0, targetEnergy: 4 },
      { atFraction: 1, targetEnergy: 8 },
    ],
    qualityPolicy: "strict",
    entries: [
      {
        id: crypto.randomUUID(),
        trackId: "track-1",
        order: 0,
        sourceStartMs: 1_000,
        sourceEndMs: 180_000,
        timelineStartMs: 0,
        playbackRate: 1,
        gainDb: -1.5,
        gainSource: "derived",
        gainTrackId: "track-1",
        gainPolicy: 1,
        transitionToNext: {
          id: crypto.randomUUID(),
          type: "phrase_mix",
          durationMs: 22_069,
          outgoingCuePointId: null,
          incomingCuePointId: null,
          parameters: {
            barCount: 16,
            targetBpm: 174,
            resolvedJoin: {
              schemaVersion: 1,
              policyVersion: 2,
              outgoingEntryId: crypto.randomUUID(),
              incomingEntryId: crypto.randomUUID(),
              transitionId: crypto.randomUUID(),
              geometry: {
                outgoingSourceStartMs: 1_000,
                outgoingSourceEndMs: 180_000,
                incomingSourceStartMs: 5_000,
                incomingSourceEndMs: 190_000,
                joinOutputAnchorMs: 156_931,
                overlapMs: 22_069,
                outgoingRate: 1,
                incomingRate: 1,
                phraseBarCount: 16,
              },
              alignment: {
                mode: "bar",
                periodMs: 1379.31,
                downbeatOffsetMs: 0,
                onsetLockBeats: null,
                confidence: null,
                coverage: null,
              },
              evidence: {
                outgoingFingerprint: "fp-1",
                incomingFingerprint: "fp-2",
                analyzerVersion: "3.13.0",
                gridSource: "analyzed",
              },
              treatment: { type: "phrase_mix", params: { barCount: 16 } },
              gain: { gainDb: -1.5, source: "derived", policyVersion: 1, trackId: "track-1" },
            },
          },
        },
      },
      {
        id: crypto.randomUUID(),
        trackId: "track-2",
        order: 1,
        sourceStartMs: 5_000,
        sourceEndMs: 190_000,
        timelineStartMs: 156_931,
        playbackRate: 1,
        gainDb: 0.5,
        gainSource: "derived",
        gainTrackId: "track-2",
        gainPolicy: 1,
        transitionToNext: null,
      },
    ],
    createdAt: "2026-10-18T10:00:00.000Z",
    updatedAt: "2026-10-18T10:00:00.000Z",
    ...overrides,
  };
}

describe("planFingerprint (W1.6)", () => {
  it("matches across fresh ids, names, timestamps, and parameter key order", () => {
    const a = samplePlan({ name: "Take 1", createdAt: "2026-10-18T10:00:00.000Z" });
    const b = samplePlan({ name: "Take 2", createdAt: "2026-10-19T12:34:56.000Z" });
    // Reverse parameter key insertion order on b.
    b.entries[0]!.transitionToNext!.parameters = {
      resolvedJoin: b.entries[0]!.transitionToNext!.parameters.resolvedJoin!,
      targetBpm: 174,
      barCount: 16,
    };
    expect(planFingerprint(a)).toBe(planFingerprint(b));
    expect(normalizePlanForComparison(a)).toEqual(normalizePlanForComparison(b));
  });

  it("changes when windows, gains, rates, or transition parameters change", () => {
    const base = samplePlan();
    const baseHash = planFingerprint(base);

    const movedWindow = samplePlan();
    movedWindow.entries[0]!.sourceEndMs += 500;
    expect(planFingerprint(movedWindow)).not.toBe(baseHash);

    const changedGain = samplePlan();
    changedGain.entries[1]!.gainDb = 1.25;
    expect(planFingerprint(changedGain)).not.toBe(baseHash);

    const changedRate = samplePlan();
    changedRate.entries[1]!.playbackRate = 1.005;
    expect(planFingerprint(changedRate)).not.toBe(baseHash);

    const changedBars = samplePlan();
    changedBars.entries[0]!.transitionToNext!.parameters.barCount = 32;
    expect(planFingerprint(changedBars)).not.toBe(baseHash);
  });
});
