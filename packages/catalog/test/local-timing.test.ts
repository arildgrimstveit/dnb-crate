import { describe, expect, it } from "vitest";
import type { GridPhaseInterval } from "@dnb-crate/domain";

import { localTimingConfidence, pairLocalTimingConfidence } from "../src/planning/local-timing.ts";

const BAR_MS = (4 * 60_000) / 174;

describe("W2.2 localTimingConfidence", () => {
  it("detects pilot-298-class local disagreement over the join window while agreeing elsewhere", () => {
    // Frozen pilot-298 shape: overall track reads clean (0-10 ms), while the
    // incoming join region (bars 16-48) disagrees at +108 ms.
    const intervals: GridPhaseInterval[] = [
      {
        startMs: 0,
        endMs: Math.round(8 * BAR_MS),
        offsetMs: 4,
        margin: 1.02,
        energy: 0.5,
        state: "agree",
      },
      {
        startMs: Math.round(8 * BAR_MS),
        endMs: Math.round(16 * BAR_MS),
        offsetMs: -3,
        margin: 1.01,
        energy: 0.5,
        state: "agree",
      },
      {
        startMs: Math.round(16 * BAR_MS),
        endMs: Math.round(24 * BAR_MS),
        offsetMs: 108,
        margin: 1.6,
        energy: 0.5,
        state: "disagree",
      },
      {
        startMs: Math.round(24 * BAR_MS),
        endMs: Math.round(32 * BAR_MS),
        offsetMs: 105,
        margin: 1.55,
        energy: 0.5,
        state: "disagree",
      },
      {
        startMs: Math.round(32 * BAR_MS),
        endMs: Math.round(40 * BAR_MS),
        offsetMs: 5,
        margin: 1.04,
        energy: 0.5,
        state: "agree",
      },
    ];

    const atJoin = localTimingConfidence(
      intervals,
      Math.round(16 * BAR_MS),
      Math.round(32 * BAR_MS),
    );
    expect(atJoin.state).toBe("disagree");
    expect(atJoin.coverage).toBe(1);
    expect(atJoin.worstOffsetMs).toBe(108);
    expect(atJoin.confidence).not.toBeNull();
    expect(atJoin.confidence!).toBeLessThan(0.5);

    const early = localTimingConfidence(intervals, 0, Math.round(16 * BAR_MS));
    expect(early.state).toBe("agree");
    expect(early.coverage).toBe(1);
    expect(early.confidence!).toBeGreaterThan(0.9);
  });

  it("abstains honestly with null confidence when intervals are missing or insufficient", () => {
    const missing = localTimingConfidence(null, 0, 20_000);
    expect(missing).toEqual({
      state: "insufficient",
      coverage: null,
      worstOffsetMs: null,
      confidence: null,
    });

    const sparse = localTimingConfidence(
      [{ startMs: 0, endMs: 20_000, offsetMs: 0, margin: 0, energy: 0.01, state: "insufficient" }],
      0,
      20_000,
    );
    expect(sparse.state).toBe("insufficient");
    expect(sparse.confidence).toBeNull();

    const pair = pairLocalTimingConfidence(
      { state: "agree", coverage: 1, worstOffsetMs: 4, confidence: 0.95 },
      sparse,
    );
    expect(pair.state).toBe("insufficient");
    expect(pair.confidence).toBeNull();
  });
});
