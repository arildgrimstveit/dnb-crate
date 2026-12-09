import { describe, expect, it } from "vitest";

import {
  assessLoudnessEvidence,
  isValidShortTermLufs,
  solveSequenceGains,
  solveSetGains,
  windowShortTermLoudness,
  type SetGainEntry,
} from "../src/loudness.ts";

describe("window-aware loudness reading (Q04)", () => {
  // A whole-file pass (firstFrameMs 0) shorter than the 3 s warm-up
  // window: every frame stays usable (L02 short-series exemption).
  const series = {
    hopMs: 100,
    firstFrameMs: 0,
    shortTermLufs: [
      -13.6,
      -13.4,
      null,
      null, // quiet, partly silent intro
      -8.0,
      -7.9,
      -8.1,
      -8.0, // body
      -6.7,
      -6.8, // hot tail
    ],
  };

  it("reads the body window's representative short-term loudness with coverage", () => {
    const body = windowShortTermLoudness(series, { startMs: 400, endMs: 800 });
    expect(body).not.toBeNull();
    expect(body!.medianLufs).toBe(-8.0);
    expect(body!.coverage).toBe(1);
    expect(body!.frameCount).toBe(4);
  });

  it("reads a different value for the hot tail - sections differ", () => {
    const tail = windowShortTermLoudness(series, { startMs: 800, endMs: 1000 });
    // p50 uses the upper-middle element for even counts (documented
    // quantile convention).
    expect(tail!.medianLufs).toBe(-6.7);
  });

  it("returns null for windows with only silent frames - unknown stays unknown", () => {
    expect(windowShortTermLoudness(series, { startMs: 200, endMs: 400 })).toBeNull();
  });

  it("bounds reads to the series but reports coverage against the REQUESTED interval (L02)", () => {
    // The reproduced defect: a 60-second request backed by one second of
    // stored data used to report 100%/array-overlap coverage. L02 makes
    // the denominator the requested interval — ~8 valid frames out of
    // 600 requested — so a truncated series can never read as complete.
    const overhang = windowShortTermLoudness(series, { startMs: 0, endMs: 60_000 });
    expect(overhang!.frameCount).toBe(10);
    expect(overhang!.requestedFrameCount).toBe(600);
    expect(overhang!.coverage).toBeCloseTo(8 / 600, 5);
  });

  it("bounds the request by the measured source duration, not the array (L02)", () => {
    // Asking past the END of a short source is not missing evidence: the
    // request is bounded by the measured duration, so coverage can reach
    // 1 for a fully covered short file.
    const shortSource = {
      hopMs: 100,
      firstFrameMs: 0,
      sourceDurationMs: 1_000,
      shortTermLufs: [-8.0, -8.1, -8.0, -8.0, -8.2, -8.0, -8.1, -8.0, -8.0, -8.1],
    };
    const read = windowShortTermLoudness(shortSource, { startMs: 0, endMs: 60_000 });
    expect(read!.requestedFrameCount).toBe(10);
    expect(read!.coverage).toBe(1);
  });

  it("treats numeric meter-floor values as invalid, not signal (L02)", () => {
    expect(isValidShortTermLufs(-70.1)).toBe(false);
    expect(isValidShortTermLufs(-70)).toBe(false);
    expect(isValidShortTermLufs(-69.9)).toBe(true);
    expect(isValidShortTermLufs(null)).toBe(false);
    expect(isValidShortTermLufs(Number.NaN)).toBe(false);
    // Some FFmpeg builds print a very negative finite floor instead of
    // -inf; those frames must not enter the median or count as coverage.
    const floored = {
      hopMs: 100,
      firstFrameMs: 0,
      shortTermLufs: [-120.0, -95.5, -8.0, -8.1],
    };
    const read = windowShortTermLoudness(floored, { startMs: 0, endMs: 400 });
    expect(read!.medianLufs).toBe(-8.0);
    expect(read!.coverage).toBe(0.5);
  });

  it("excludes the meter's 3 s warm-up frames from medians (L02)", () => {
    // A whole-file pass (firstFrameMs 0): frames in the first 3 s carry
    // the meter's fill history, not a full 3 s window of signal.
    const wholeFile = {
      hopMs: 100,
      firstFrameMs: 0,
      shortTermLufs: [
        ...Array.from({ length: 30 }, () => -20), // warm-up region
        ...Array.from({ length: 10 }, () => -8.0), // real signal
      ],
    };
    const read = windowShortTermLoudness(wholeFile, { startMs: 0, endMs: 4_000 });
    expect(read).not.toBeNull();
    expect(read!.medianLufs).toBe(-8);
    // 10 signal frames of 40 requested — the 30 warm-up frames reduce
    // coverage even though they carried values.
    expect(read!.coverage).toBeCloseTo(10 / 40, 5);
    // A window fully inside the signal region reads complete.
    const body = windowShortTermLoudness(wholeFile, { startMs: 3_000, endMs: 4_000 });
    expect(body!.medianLufs).toBe(-8);
    expect(body!.coverage).toBe(1);
  });
});

describe("L02 loudness evidence assessment", () => {
  const usableRow = {
    frameCount: 3,
    shortTermLufs: [-8, -8.1, -8.0],
    sourceIdentity: "ebur128/peak=true@7.0.2",
    contentHash: "aaaaaaaaaaaaaaaa",
  };

  it("reports missing when no row exists", () => {
    const assessment = assessLoudnessEvidence(null);
    expect(assessment.status).toBe("missing");
    expect(assessment.reason).toEqual(expect.any(String));
    expect(assessment.policyVersion).toBe(1);
  });

  it("reports invalid for empty or all-invalid series - a failed measurement is never current evidence", () => {
    for (const row of [
      { ...usableRow, frameCount: 0, shortTermLufs: [] },
      { ...usableRow, shortTermLufs: [null, null] },
      { ...usableRow, shortTermLufs: [-120, -95] },
    ]) {
      const assessment = assessLoudnessEvidence(row);
      expect(assessment.status).toBe("invalid");
      expect(assessment.reason).toMatch(/failed measurement|no valid short-term/);
    }
  });

  it("reports stale on content change and meter change independently", () => {
    const contentStale = assessLoudnessEvidence(usableRow, {
      contentHash: "bbbbbbbbbbbbbbbb",
    });
    expect(contentStale.status).toBe("stale");
    expect(contentStale.reason).toMatch(/content hash/);
    const meterStale = assessLoudnessEvidence(usableRow, {
      contentHash: "aaaaaaaaaaaaaaaa",
      meterIdentity: "ebur128/peak=true@8.0.0",
    });
    expect(meterStale.status).toBe("stale");
    expect(meterStale.reason).toMatch(/meter identity/);
  });

  it("usable rows pass and the policy version is recorded", () => {
    const assessment = assessLoudnessEvidence(usableRow, {
      contentHash: "aaaaaaaaaaaaaaaa",
      meterIdentity: "ebur128/peak=true@7.0.2",
    });
    expect(assessment.status).toBe("usable");
    expect(assessment.reason).toBeNull();
    expect(assessment.policyVersion).toBe(1);
  });
});

describe("joint attenuate-first gain solver (Q04)", () => {
  it("attenuates the hot track instead of leaving the reproduced 5.9 LU difference", () => {
    // The roadmap's reproduced policy failure: levelMatchGainDb(-16, -10,
    // -0.1) returned +0.1 with true-peak headroom - the -10 LUFS track
    // pinned at 0 dB, leaving a 5.9 LU planned difference. The solver
    // brings the hot track DOWN to the quiet one within the -6 floor.
    const entries: SetGainEntry[] = [
      { id: "quiet", bodyShortTermLufs: -16.0, truePeakDb: -12.0, currentGainDb: 0 },
      { id: "hot", bodyShortTermLufs: -10.0, truePeakDb: -0.1, currentGainDb: 0 },
    ];
    const solution = solveSetGains(entries);
    expect(solution.referenceLufs).toBe(-16.0);
    const quiet = solution.gains.find((g) => g.id === "quiet")!;
    const hot = solution.gains.find((g) => g.id === "hot")!;
    // Attenuate-first: the quiet track defines the reference (0 dB) and
    // the HOT track comes DOWN the full 6 dB to meet it - zero total
    // boost, zero residual, where the old policy left 5.9 LU standing.
    expect(quiet.gainDb).toBe(0);
    expect(hot.gainDb).toBe(-6);
    expect(hot.residualLufs).toBeCloseTo(0, 1);
    expect(solution.totalBoostDb).toBe(0);
  });

  it("prefers zero-boost solutions when bodies already agree", () => {
    const entries: SetGainEntry[] = [
      { id: "a", bodyShortTermLufs: -9.0, truePeakDb: -1.0, currentGainDb: 0 },
      { id: "b", bodyShortTermLufs: -9.2, truePeakDb: -1.5, currentGainDb: 0 },
    ];
    const solution = solveSetGains(entries);
    expect(solution.totalBoostDb).toBe(0);
    expect(solution.gains.every((g) => g.gainDb <= 0)).toBe(true);
  });

  it("reports residuals when limits conflict instead of silently accepting", () => {
    // 10 LU spread with a -6 floor cannot be closed from either end.
    const entries: SetGainEntry[] = [
      { id: "very-quiet", bodyShortTermLufs: -20.0, truePeakDb: -0.1, currentGainDb: 0 },
      { id: "very-hot", bodyShortTermLufs: -10.0, truePeakDb: -0.1, currentGainDb: 0 },
    ];
    const solution = solveSetGains(entries);
    const residuals = solution.gains.filter((g) => Math.abs(g.residualLufs) > 0.05);
    expect(residuals.length).toBeGreaterThan(0);
    // The reported residual states exactly how much mismatch remains.
    const totalResidual = solution.gains.reduce((sum, g) => sum + Math.abs(g.residualLufs), 0);
    expect(totalResidual).toBeGreaterThan(3.5);
  });

  it("passes entries without loudness through untouched - unknown stays unknown", () => {
    const entries: SetGainEntry[] = [
      { id: "known", bodyShortTermLufs: -9.0, truePeakDb: -1.0, currentGainDb: 0 },
      { id: "unknown", bodyShortTermLufs: null, truePeakDb: null, currentGainDb: -2.5 },
    ];
    const solution = solveSetGains(entries);
    const unknown = solution.gains.find((g) => g.id === "unknown")!;
    expect(unknown.matched).toBe(false);
    expect(unknown.gainDb).toBe(-2.5);
  });

  it("handles a single-entry set", () => {
    const solution = solveSetGains([
      { id: "solo", bodyShortTermLufs: -8.0, truePeakDb: -1.0, currentGainDb: 0 },
    ]);
    expect(solution.referenceLufs).toBe(-8.0);
    expect(solution.gains[0]!.gainDb).toBe(0);
  });
});

describe("L04 sequence constraint solver", () => {
  it("finds the -11.2 LUFS boundary solution the body-reference solver misses", () => {
    // The investigation's pure-helper counterexample: Feel Love Again
    // body -6.0 LUFS / peak +1.9 dBTP, Love You So body -7.8 LUFS /
    // peak +3.3 dBTP. Independent caps give -2.0/-3.4 dB (3.2 LU
    // mismatch); a common reference at a BODY value cannot fix it. The
    // chain solver attenuates the louder deck past its cap-suggested
    // anchor to close the step: the incoming deck sits at its -3.4 dB
    // peak cap, the outgoing deck comes down to meet it, and the decks
    // land within the 1 LU aim (-11.2 LUFS territory).
    const solved = solveSequenceGains(
      [
        { id: "a", bodyLufs: -6.0, truePeakDb: 1.9 },
        { id: "b", bodyLufs: -7.8, truePeakDb: 3.3 },
      ],
      [{ ungainedDifferenceLu: -1.8 }],
    );
    expect(solved.status).toBe("solved");
    const ga = solved.gains[0]!;
    const gb = solved.gains[1]!;
    // The incoming deck is pinned at its peak cap; the outgoing deck
    // comes down (never above the -2.0 dB cap a body-match would use).
    expect(gb.gainDb).toBeCloseTo(-3.3, 2);
    expect(gb.atBound).toBe("max");
    expect(ga.gainDb).toBeLessThanOrEqual(-2.0 + 0.011);
    expect(ga.gainDb).toBeGreaterThanOrEqual(-6);
    expect(Math.abs(solved.joins[0]!.predictedStepLu!)).toBeLessThanOrEqual(1.01);
    expect(solved.joins[0]!.withinBudget).toBe(true);
  });

  it("handles both directions (drop and rise)", () => {
    const drop = solveSequenceGains(
      [
        { id: "a", bodyLufs: -8, truePeakDb: -1 },
        { id: "b", bodyLufs: -16, truePeakDb: -8 },
      ],
      [{ ungainedDifferenceLu: -8 }],
    );
    expect(drop.status).toBe("solved");
    expect(Math.abs(drop.joins[0]!.predictedStepLu!)).toBeLessThanOrEqual(2.01);
    const rise = solveSequenceGains(
      [
        { id: "a", bodyLufs: -16, truePeakDb: -8 },
        { id: "b", bodyLufs: -8, truePeakDb: -1 },
      ],
      [{ ungainedDifferenceLu: 8 }],
    );
    expect(rise.status).toBe("solved");
    expect(Math.abs(rise.joins[0]!.predictedStepLu!)).toBeLessThanOrEqual(2.01);
  });

  it("solves the A-B-C chain where a naive B-C repair would break A-B", () => {
    // A(-8) -> B(-9) -> C(-16, hot peak): fixing B->C by boosting C alone
    // is capped, so B must come down - which would break A->B unless A
    // comes down too. The chain solver moves the whole connected
    // component together and BOTH joins stay inside the budget.
    const solved = solveSequenceGains(
      [
        { id: "a", bodyLufs: -8, truePeakDb: -1 },
        { id: "b", bodyLufs: -9, truePeakDb: -1 },
        { id: "c", bodyLufs: -16, truePeakDb: -1 },
      ],
      [{ ungainedDifferenceLu: -1 }, { ungainedDifferenceLu: -7 }],
      { budgetLu: 2 },
    );
    expect(solved.status).toBe("solved");
    for (const join of solved.joins) {
      expect(join.withinBudget).toBe(true);
      expect(Math.abs(join.predictedStepLu!)).toBeLessThanOrEqual(2.01);
    }
    // The repair moved B AND its upstream neighbor - a B-only fix would
    // have pushed A->B out of budget.
    expect(solved.gains[1]!.gainDb).toBeLessThan(0);
    expect(solved.gains[0]!.gainDb).toBeLessThan(0);
  });

  it("reports the blocking local window when the chain truly cannot close", () => {
    // A(-8) -> B(-8) -> C(-16 with +2.9 dBTP): C's peak caps its boost at
    // -3 dB, so B->C needs 5+ dB of B attenuation - beyond the -6 floor
    // once A->B must also hold. No silent clamping: the blocking
    // constraint is named.
    const solved = solveSequenceGains(
      [
        { id: "a", bodyLufs: -8, truePeakDb: -1 },
        { id: "b", bodyLufs: -8, truePeakDb: -1 },
        { id: "c", bodyLufs: -16, truePeakDb: 2.9 },
      ],
      [{ ungainedDifferenceLu: 0 }, { ungainedDifferenceLu: -8 }],
    );
    expect(solved.status).toBe("unsatisfiable");
    expect(solved.blocking).not.toBeNull();
    expect(["local-window", "peak-bound", "gain-bound"]).toContain(solved.blocking!.kind);
  });

  it("keeps two loud bodies usable over a quiet blend", () => {
    // Two loud bodies with a quiet blend between them: the middle deck
    // cannot reach the loud ones, so the loud ones come down.
    const solved = solveSequenceGains(
      [
        { id: "a", bodyLufs: -6, truePeakDb: -1 },
        { id: "b", bodyLufs: -14, truePeakDb: -1 },
        { id: "c", bodyLufs: -6, truePeakDb: -1 },
      ],
      [{ ungainedDifferenceLu: -8 }, { ungainedDifferenceLu: 8 }],
    );
    expect(solved.status).toBe("solved");
    expect(Math.abs(solved.joins[0]!.predictedStepLu!)).toBeLessThanOrEqual(2.01);
    expect(Math.abs(solved.joins[1]!.predictedStepLu!)).toBeLessThanOrEqual(2.01);
    expect(solved.gains[0]!.gainDb).toBeLessThan(0);
    expect(solved.gains[2]!.gainDb).toBeLessThan(0);
  });

  it("reports a source peak demanding more attenuation than the -6 dB floor", () => {
    const solved = solveSequenceGains(
      [
        { id: "a", bodyLufs: -8, truePeakDb: 6.5 }, // max gain -6.6 < min -6
        { id: "b", bodyLufs: -8, truePeakDb: -1 },
      ],
      [{ ungainedDifferenceLu: 0 }],
    );
    expect(solved.status).toBe("unsatisfiable");
    expect(solved.blocking!.kind).toBe("peak-bound");
    expect(solved.blocking!.detail).toMatch(/more attenuation/);
  });

  it("holds explicit pins exactly and names the pin when it blocks", () => {
    const pinned = solveSequenceGains(
      [
        { id: "a", bodyLufs: -8, truePeakDb: -1, pinnedGainDb: 0 },
        { id: "b", bodyLufs: -8, truePeakDb: -1 },
      ],
      [{ ungainedDifferenceLu: 0 }],
    );
    expect(pinned.status).toBe("solved");
    expect(pinned.gains[0]!.gainDb).toBe(0);
    expect(pinned.gains[0]!.atBound).toBe("pin");
    expect(pinned.gains[1]!.gainDb).toBeCloseTo(0, 2);

    const blocking = solveSequenceGains(
      [
        { id: "a", bodyLufs: -8, truePeakDb: -1, pinnedGainDb: -6 },
        { id: "b", bodyLufs: -8, truePeakDb: -1, pinnedGainDb: 3 },
      ],
      [{ ungainedDifferenceLu: 0 }],
    );
    expect(blocking.status).toBe("unsatisfiable");
    expect(blocking.blocking!.kind).toBe("pin");
  });

  it("reports gains at bounds without exceeding them (no clipped solutions)", () => {
    // A high-crest-factor incoming: quiet body but a +2 dBTP peak, so
    // boosts cap at -2.0 dB; the outgoing deck must come down to close
    // the step. The incoming gain lands AT its bound and never beyond.
    const solved = solveSequenceGains(
      [
        { id: "a", bodyLufs: -10, truePeakDb: -9 },
        { id: "b", bodyLufs: -16, truePeakDb: 2 },
      ],
      [{ ungainedDifferenceLu: -4 }],
    );
    expect(solved.status).toBe("solved");
    expect(solved.gains[1]!.gainDb).toBeCloseTo(-2.0, 2);
    expect(solved.gains[1]!.atBound).toBe("max");
    expect(solved.gains[1]!.gainDb).toBeLessThanOrEqual(-2.0 + 0.011);
    expect(Math.abs(solved.joins[0]!.predictedStepLu!)).toBeLessThanOrEqual(1.01);
    expect(solved.joins[0]!.withinBudget).toBe(true);
  });

  it("is deterministic under ties", () => {
    const entries = [
      { id: "a", bodyLufs: -8, truePeakDb: -1 },
      { id: "b", bodyLufs: -12, truePeakDb: -1 },
      { id: "c", bodyLufs: -12, truePeakDb: -1 },
      { id: "d", bodyLufs: -8, truePeakDb: -1 },
    ];
    const joins = [
      { ungainedDifferenceLu: -4 },
      { ungainedDifferenceLu: 0 },
      { ungainedDifferenceLu: 4 },
    ];
    const first = solveSequenceGains(entries, joins);
    for (let run = 0; run < 5; run += 1) {
      expect(solveSequenceGains(entries, joins)).toEqual(first);
    }
  });

  it("keeps unknown measurements unconstrained and reported, never guessed", () => {
    const solved = solveSequenceGains(
      [
        { id: "a", bodyLufs: -8, truePeakDb: -1 },
        { id: "b", bodyLufs: null, truePeakDb: null },
      ],
      [{ ungainedDifferenceLu: null }],
    );
    expect(solved.status).toBe("solved");
    expect(solved.joins[0]!.withinBudget).toBeNull();
    expect(solved.unknownJoins).toEqual([0]);
    expect(solved.unknownEntries).toEqual([1]);
  });

  it("strictly meets budgetLu after rounding (never 2.01 LU) on tight chains", () => {
    // 10-entry chain whose feasible corridor is narrow (every join requires
    // exact propagation); rounded gains must keep every step <= 2.00 LU.
    const entries = Array.from({ length: 10 }, (_, i) => ({
      id: `t${i}`,
      bodyLufs: i % 2 === 0 ? -6 : -13,
      truePeakDb: i === 9 ? 1.5 : -1,
    }));
    const joins = Array.from({ length: 9 }, (_, i) => ({
      ungainedDifferenceLu: i % 2 === 0 ? -5.9 : 5.9,
    }));
    const solved = solveSequenceGains(entries, joins, { budgetLu: 2, aimLu: 1 });
    expect(solved.status).toBe("solved");
    for (const join of solved.joins) {
      expect(join.withinBudget).toBe(true);
      expect(Math.abs(join.predictedStepLu!)).toBeLessThanOrEqual(2);
    }
  });

  it("intersects optional bodyDifferenceLu constraint with the solo step constraint", () => {
    // Solo difference is -2 LU (easy on its own), but the incoming body is
    // +4 LU louder than outgoing solo: no static gain can keep BOTH solo and
    // body within +/-2 LU (spread = 6 LU > 4 LU).
    const infeasible = solveSequenceGains(
      [
        { id: "a", bodyLufs: -8, truePeakDb: -1 },
        { id: "b", bodyLufs: -8, truePeakDb: -1 },
      ],
      [{ ungainedDifferenceLu: -2, bodyDifferenceLu: 4 }],
      { budgetLu: 2 },
    );
    expect(infeasible.status).toBe("unsatisfiable");
    expect(infeasible.blocking!.kind).toBe("local-window");

    // When solo (-3) and body (-1) differ by 2 LU, g_b - g_a = +2 satisfies
    // BOTH within +/-1 LU!
    const feasible = solveSequenceGains(
      [
        { id: "a", bodyLufs: -8, truePeakDb: -1 },
        { id: "b", bodyLufs: -8, truePeakDb: -1 },
      ],
      [{ ungainedDifferenceLu: -3, bodyDifferenceLu: -1 }],
      { budgetLu: 2 },
    );
    expect(feasible.status).toBe("solved");
    const delta = feasible.gains[1]!.gainDb - feasible.gains[0]!.gainDb;
    expect(Math.abs(-3 + delta)).toBeLessThanOrEqual(2);
    expect(Math.abs(-1 + delta)).toBeLessThanOrEqual(2);
  });
});
