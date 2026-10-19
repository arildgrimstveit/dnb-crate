import { describe, expect, it } from "vitest";

import {
  assessLoudnessEvidence,
  isValidShortTermLufs,
  solveSetGains,
  windowShortTermLoudness,
  type SetGainEntry,
} from "../src/loudness.ts";

describe("window-aware loudness reading (Q04)", () => {
  // firstFrameMs 10 000: the pass began 10 s into the source, so none of
  // these frames sit in the meter's 3 s warm-up region (L02).
  const series = {
    hopMs: 100,
    firstFrameMs: 10_000,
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
      firstFrameMs: 10_000,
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
      firstFrameMs: 10_000,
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
    expect(assessLoudnessEvidence(null)).toEqual({
      status: "missing",
      reason: expect.any(String),
      policyVersion: 1,
    });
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
