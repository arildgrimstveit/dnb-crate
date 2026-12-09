import { describe, expect, it } from "vitest";
import {
  REPAIR_MAX_ALTERNATIVES_PER_JOIN,
  REPAIR_MAX_FULL_RENDERS,
  isJoinPinned,
  orderedRemediesFor,
  type SetPlanV1,
  type TimeIndexedLoudness,
} from "@dnb-crate/domain";

import type { CatalogService } from "../src/service.ts";
import { preScreenPlanJoinLoudness } from "../src/planning/join-repair.ts";

function makePlan(): SetPlanV1 {
  return {
    schemaVersion: 1,
    id: "11111111-1111-1111-1111-111111111111",
    name: "Repair policy fixture",
    targetDurationMs: 600_000,
    targetBpm: 174,
    requestedArc: [{ atFraction: 0, targetEnergy: 6 }],
    qualityPolicy: "strict",
    entries: [
      {
        id: "e1",
        trackId: "t1",
        order: 0,
        sourceStartMs: 0,
        sourceEndMs: 180_000,
        timelineStartMs: 0,
        playbackRate: 1,
        gainDb: 0,
        transitionToNext: {
          id: "tr1",
          type: "phrase_mix",
          durationMs: 22_069,
          outgoingCuePointId: null,
          incomingCuePointId: null,
          parameters: {},
        },
      },
      {
        id: "e2",
        trackId: "t2",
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
}

describe("W3.1 repair policy and pin guards", () => {
  it("exposes bounded Decision D4 defaults and least-disruptive remedy order", () => {
    expect(REPAIR_MAX_ALTERNATIVES_PER_JOIN).toBe(3);
    expect(REPAIR_MAX_FULL_RENDERS).toBe(2);
    expect(orderedRemediesFor("STORED_GRID_RESIDUAL")).toEqual([
      "next-candidate",
      "treatment-change",
      "replace-track",
    ]);
    expect(orderedRemediesFor("LOUDNESS_CONTINUITY")).toEqual([
      "sequence-gains",
      "next-candidate",
      "replace-track",
    ]);
  });

  it("blocks pinned joins (applied recipe, required transition, pinned rate/gain)", () => {
    const clean = makePlan();
    expect(isJoinPinned(clean, 0).pinned).toBe(false);

    const recipePlan = makePlan();
    recipePlan.entries[0]!.transitionToNext!.parameters.appliedRecipeId = "rec-1";
    const recipeCheck = isJoinPinned(recipePlan, 0);
    expect(recipeCheck.pinned).toBe(true);
    expect(recipeCheck.reason).toMatch(/applied recipe/);

    const reqCheck = isJoinPinned(clean, 0, {
      requiredTransitions: [
        { outgoingTrackId: "t1", incomingTrackId: "t2", strength: "required", reuse: "pair" },
      ],
    });
    expect(reqCheck.pinned).toBe(true);

    const bothPinned = makePlan();
    bothPinned.entries[0]!.gainSource = "pinned";
    bothPinned.entries[1]!.rateSource = "pinned";
    expect(isJoinPinned(bothPinned, 0).pinned).toBe(true);

    const incomingOnlyPinned = makePlan();
    incomingOnlyPinned.entries[1]!.gainSource = "pinned";
    const partial = isJoinPinned(incomingOnlyPinned, 0);
    expect(partial.pinned).toBe(false);
    expect(partial.incomingPinned).toBe(true);
    expect(partial.outgoingPinned).toBe(false);
  });

  it("preScreenPlanJoinLoudness rejects a repair candidate whose stored series predicts an endpoint drop", () => {
    const plan = makePlan();
    const mkSeries = (lufs: number): TimeIndexedLoudness => ({
      schemaVersion: 1,
      units: "LUFS",
      hopMs: 100,
      sourceIdentity: "test",
      frameCount: 2000,
      shortTermLufs: Array.from({ length: 2000 }, () => lufs),
      momentaryLufs: Array.from({ length: 2000 }, () => lufs),
      coverage: 1,
      medianShortTermLufs: lufs,
      p10ShortTermLufs: lufs,
      p90ShortTermLufs: lufs,
      integratedLufs: lufs,
      truePeakDb: -1,
      firstFrameMs: 0,
      sourceDurationMs: 200_000,
      meterVersion: "ebur128-v1",
      measuredAt: new Date().toISOString(),
    });
    const fakeService = {
      loudnessSeriesFor: (id: string) => (id === "t1" ? mkSeries(-6) : mkSeries(-10.5)),
    } as unknown as CatalogService;
    const result = preScreenPlanJoinLoudness(fakeService, plan, [0]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/endpoint step -4\.5 LU/);
    }
  });
});
