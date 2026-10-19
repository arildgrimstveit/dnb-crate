import { describe, expect, it } from "vitest";

import { constantSeries } from "../src/planning/loudness-profile.ts";
import { planSequenceGains } from "../src/planning/gain-plan.ts";

const DURATION_MS = 300_000;

describe("L04 gain-plan orchestration", () => {
  it("derives join differences from the L03 regions and solves the incident chain", () => {
    // Feel Love Again: loud local tail (-4.7) under the outgoing solo
    // window, hot source peak. Love You So: quiet local material
    // (-8.0), even hotter peak. The ungained local difference is
    // -3.3 LU; whole-track summaries read a benign -1.8.
    const outgoing = constantSeries(null, {
      durationMs: DURATION_MS,
      segments: [
        { fromMs: 0, lufs: -9.5 },
        { fromMs: 180_000, lufs: -4.7 },
      ],
    });
    const incoming = constantSeries(null, {
      durationMs: DURATION_MS,
      segments: [
        { fromMs: 0, lufs: -8.0 },
        { fromMs: 90_000, lufs: -6.5 },
      ],
    });
    const result = planSequenceGains({
      entries: [
        {
          entryId: "e1",
          trackId: "feel-love-again",
          gainDb: 0,
          truePeakDb: 1.9,
        },
        {
          entryId: "e2",
          trackId: "love-you-so",
          gainDb: 0,
          truePeakDb: 3.3,
        },
      ],
      joins: [
        {
          outgoing: {
            trackId: "feel-love-again",
            sourceStartMs: 60_000,
            sourceEndMs: 240_000,
            playbackRate: 1,
          },
          incoming: {
            trackId: "love-you-so",
            sourceStartMs: 30_000,
            sourceEndMs: 210_000,
            playbackRate: 1,
          },
          overlapMs: 44_138,
        },
      ],
      seriesByTrackId: new Map([
        ["feel-love-again", outgoing],
        ["love-you-so", incoming],
      ]),
    });
    expect(result.status).toBe("solved");
    // The solver saw the LOCAL difference (-3.3), not the whole-track
    // one: the incoming deck is capped at -3.4 dB by its +3.3 dBTP peak
    // and the outgoing deck comes down to meet it.
    const join = result.joins[0]!;
    expect(join.ungainedDifferenceLu!).toBeCloseTo(-3.3, 1);
    expect(join.withinBudget).toBe(true);
    expect(Math.abs(join.predictedStepLu!)).toBeLessThanOrEqual(1.01);
    const gains = new Map(result.gains.map((gain) => [gain.entryId, gain.gainDb]));
    expect(gains.get("e2")).toBeCloseTo(-3.4, 2);
    expect(gains.get("e1")!).toBeLessThanOrEqual(-2.0 + 0.011);
  });

  it("passes explicit pins through and reports the blocker when a pin breaks the chain", () => {
    const flat = (lufs: number) => constantSeries(lufs, { durationMs: DURATION_MS });
    const result = planSequenceGains({
      entries: [
        { entryId: "a", trackId: "a", gainDb: 0, truePeakDb: -1 },
        { entryId: "b", trackId: "b", gainDb: 3, gainSource: "pinned", truePeakDb: -1 },
        { entryId: "c", trackId: "c", gainDb: 0, truePeakDb: -1 },
      ],
      joins: [
        {
          outgoing: { trackId: "a", sourceStartMs: 60_000, sourceEndMs: 240_000, playbackRate: 1 },
          incoming: { trackId: "b", sourceStartMs: 30_000, sourceEndMs: 210_000, playbackRate: 1 },
          overlapMs: 30_000,
        },
        {
          outgoing: { trackId: "b", sourceStartMs: 30_000, sourceEndMs: 210_000, playbackRate: 1 },
          incoming: { trackId: "c", sourceStartMs: 60_000, sourceEndMs: 240_000, playbackRate: 1 },
          overlapMs: 30_000,
        },
      ],
      seriesByTrackId: new Map([
        ["a", flat(-8)],
        // b's local windows are 13 LU quieter than both neighbors: even
        // -6 dB on both flanks cannot bridge a +3 dB pinned middle
        // within the 2 LU budget.
        ["b", flat(-21)],
        ["c", flat(-8)],
      ]),
    });
    expect(result.status).toBe("unsatisfiable");
    expect(result.blocking).not.toBeNull();
    // The blocking reason names the actual constraint class.
    expect(["pin", "local-window", "gain-bound", "peak-bound"]).toContain(result.blocking!.kind);
  });

  it("keeps joins with missing local evidence unconstrained but reported", () => {
    const result = planSequenceGains({
      entries: [
        { entryId: "a", trackId: "a", gainDb: 0, truePeakDb: null },
        { entryId: "b", trackId: "b", gainDb: 0, truePeakDb: null },
      ],
      joins: [
        {
          outgoing: { trackId: "a", sourceStartMs: 0, sourceEndMs: 200_000, playbackRate: 1 },
          incoming: { trackId: "b", sourceStartMs: 0, sourceEndMs: 200_000, playbackRate: 1 },
          overlapMs: 30_000,
        },
      ],
      seriesByTrackId: new Map(),
    });
    expect(result.status).toBe("solved");
    expect(result.unknownJoins).toEqual([0]);
    expect(result.joins[0]!.withinBudget).toBeNull();
    expect(result.profiles[0]!.sufficientEvidence).toBe(false);
  });
});
