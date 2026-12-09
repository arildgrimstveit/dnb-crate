import { describe, expect, it } from "vitest";

import {
  evaluateJoinOutputLoudness,
  outputBarMs,
  type OutputLoudnessCurve,
} from "../src/render/loudness-check.ts";

const BAR_MS = (4 * 60_000) / 174;
const DURATION_MS = 120_000;
const OVERLAP_START_MS = 60_000;
const OVERLAP_MS = 8 * BAR_MS; // ~5.8 bars

function curveFrom(
  levels: Array<{ fromMs: number; lufs: number | null }>,
  options: { durationMs?: number; hopMs?: number } = {},
): OutputLoudnessCurve {
  const durationMs = options.durationMs ?? DURATION_MS;
  const hopMs = options.hopMs ?? 100;
  const frames: Array<{ timeMs: number; shortTermLufs: number | null }> = [];
  for (let t = 100; t <= durationMs; t += hopMs) {
    let value: number | null = null;
    for (const level of levels) {
      if (t >= level.fromMs) {
        value = level.lufs;
      }
    }
    frames.push({ timeMs: t, shortTermLufs: value });
  }
  return { hopMs, frames, integratedLufs: null, truePeakDb: null };
}

const geometry = {
  overlapStartMs: OVERLAP_START_MS,
  overlapMs: OVERLAP_MS,
  barMs: null,
  durationMs: DURATION_MS,
  nextJoinOverlapStartMs: null,
};

describe("L05 output loudness check", () => {
  it("passes equal-integrated endpoints with a quiet local tail read correctly", () => {
    // Whole-track integrated equal, but the local outgoing tail is
    // louder: the curve anchors read the ACTUAL intervals.
    const curve = curveFrom([
      { fromMs: 0, lufs: -14.0 },
      { fromMs: OVERLAP_START_MS - 10_000, lufs: -10.0 },
      { fromMs: OVERLAP_START_MS + OVERLAP_MS, lufs: -10.2 },
    ]);
    const check = evaluateJoinOutputLoudness(curve, geometry);
    expect(check.endpointStepLu).toBeCloseTo(-0.2, 1);
    expect(check.status).toBe("pass");
    expect(check.preAnchor.medianLufs).toBeCloseTo(-10.0, 1);
  });

  it("flags a deep mid-overlap hole despite passing endpoints", () => {
    const curve = curveFrom([
      { fromMs: 0, lufs: -14.0 },
      // hole: most of the blend drops far below both endpoints
      { fromMs: OVERLAP_START_MS, lufs: -25.0 },
      { fromMs: OVERLAP_START_MS + 4 * BAR_MS, lufs: -14.2 },
    ]);
    const check = evaluateJoinOutputLoudness(curve, geometry);
    expect(check.endpointStepLu).toBeCloseTo(-0.2, 1);
    expect(check.overlapExcursion).not.toBeNull();
    expect(check.overlapExcursion!.signedLu).toBeLessThan(-3);
    expect(check.overlapExcursion!.durationMs).toBeGreaterThanOrEqual(BAR_MS);
    expect(check.status).toBe("review");
    expect(check.reasons.join(" ")).toMatch(/overlap hole/);
  });

  it("flags a mid-overlap swell", () => {
    const curve = curveFrom([
      { fromMs: 0, lufs: -14.0 },
      { fromMs: OVERLAP_START_MS, lufs: -6.0 },
      { fromMs: OVERLAP_START_MS + 5 * BAR_MS, lufs: -14.2 },
    ]);
    const check = evaluateJoinOutputLoudness(curve, geometry);
    expect(check.overlapExcursion!.signedLu).toBeGreaterThan(3);
    expect(check.reasons.join(" ")).toMatch(/overlap swell/);
    expect(check.status).toBe("review");
  });

  it("ignores dips shorter than one full bar", () => {
    const curve = curveFrom([
      { fromMs: 0, lufs: -14.0 },
      { fromMs: OVERLAP_START_MS, lufs: -25.0 },
      { fromMs: OVERLAP_START_MS + 0.5 * BAR_MS, lufs: -14.2 },
    ]);
    const check = evaluateJoinOutputLoudness(curve, geometry);
    expect(check.overlapExcursion).toBeNull();
    expect(check.status).toBe("pass");
  });

  it("fails a compensated quiet intro that blasts later in the body", () => {
    // Endpoints match; ~4.8 bars after the post anchor the incoming
    // body jumps +5 LU - the compensated-intro blast class.
    const postEnd = OVERLAP_START_MS + OVERLAP_MS + 3_000 + 8 * BAR_MS;
    const curve = curveFrom([
      { fromMs: 0, lufs: -14.0 },
      { fromMs: OVERLAP_START_MS + OVERLAP_MS, lufs: -14.2 },
      { fromMs: postEnd + 2 * BAR_MS, lufs: -9.2 },
    ]);
    const check = evaluateJoinOutputLoudness(curve, geometry);
    expect(check.body).not.toBeNull();
    expect(check.body!.stepLu).toBeGreaterThan(3);
    expect(check.status).toBe("fail");
    expect(check.reasons.join(" ")).toMatch(/incoming body/);
  });

  it("stays unmeasured with no curve or no valid anchor frames", () => {
    expect(evaluateJoinOutputLoudness(null, geometry).status).toBe("unmeasured");
    const silent = curveFrom([{ fromMs: 0, lufs: null }]);
    const check = evaluateJoinOutputLoudness(silent, geometry);
    expect(check.status).toBe("unmeasured");
    expect(check.reasons.join(" ")).toMatch(/no valid short-term frames/);
  });

  it("skips the first 3 s after the handover (trailing meter window)", () => {
    // The blend's tail history bleeds into the first 3 s after the
    // overlap; those frames must not color the post anchor. Curve:
    // loud decay artifacts for 3 s, then the real incoming level.
    const overlapEnd = OVERLAP_START_MS + OVERLAP_MS;
    const curve = curveFrom([
      { fromMs: 0, lufs: -14.0 },
      { fromMs: OVERLAP_START_MS, lufs: -14.0 },
      { fromMs: overlapEnd, lufs: -20.0 }, // trailing-window history
      { fromMs: overlapEnd + 3_000, lufs: -14.2 }, // real level
    ]);
    const check = evaluateJoinOutputLoudness(curve, geometry);
    expect(check.postAnchor.medianLufs).toBeCloseTo(-14.2, 1);
    expect(check.endpointStepLu).toBeCloseTo(-0.2, 1);
    expect(check.status).toBe("pass");
  });

  it("never crosses the neighboring join with the body window", () => {
    const nextJoinStart = OVERLAP_START_MS + OVERLAP_MS + 3_000 + 5 * BAR_MS;
    const curve = curveFrom([
      { fromMs: 0, lufs: -14.0 },
      { fromMs: OVERLAP_START_MS + OVERLAP_MS, lufs: -14.2 },
      // blast begins INSIDE the next join's territory: not this join's
      // body evidence
      { fromMs: nextJoinStart + BAR_MS, lufs: -5.0 },
    ]);
    const check = evaluateJoinOutputLoudness(curve, {
      ...geometry,
      nextJoinOverlapStartMs: nextJoinStart,
    });
    const bodyStep = check.body == null ? null : check.body.stepLu;
    expect(bodyStep == null || bodyStep < 3).toBe(true);
    expect(check.status).toBe("pass");
  });

  it("derives bar length from the transition's own bar count", () => {
    // 8 bars over an 8000 ms overlap: bar = 1000 ms exactly.
    expect(outputBarMs({ overlapMs: 8_000, barCount: 8, bpm: null, playbackRate: 1 })).toBe(1000);
    // Fallback tempo when no bar count exists: the join's OUTPUT-time
    // BPM (the plan tempo — the playback rate already maps source BPMs
    // into output time).
    expect(outputBarMs({ overlapMs: 0, barCount: null, bpm: null, playbackRate: 1 })).toBeCloseTo(
      BAR_MS,
      5,
    );
    expect(outputBarMs({ overlapMs: 0, barCount: null, bpm: 170, playbackRate: 174 / 170 })).toBe(
      (4 * 60_000) / 170,
    );
  });

  it("requires at least one full bar for anchor sufficiency even when bounded by mix start/end", () => {
    // 1000 ms before overlapStart (< 1 bar at 174 BPM = ~1379 ms) with 100%
    // frame coverage: must NOT pass as sufficient.
    const curve: OutputLoudnessCurve = {
      hopMs: 100,
      frames: Array.from({ length: 1200 }, (_, i) => ({
        timeMs: i * 100,
        shortTermLufs: -14.0,
      })),
      integratedLufs: -14.0,
      truePeakDb: -1.0,
    };
    const check = evaluateJoinOutputLoudness(curve, {
      ...geometry,
      overlapStartMs: 1_000,
    });
    expect(check.preAnchor.coverage).toBe(1);
    expect(check.preAnchor.sufficient).toBe(false);
    expect(check.status).toBe("unmeasured");
  });

  it("never bleeds preAnchor into the previous join or postAnchor into the next join", () => {
    // Previous join ended 5 bars before overlapStart; next join starts
    // 5 bars after postWindow start. Neither anchor window may cross those
    // neighboring overlap boundaries.
    const prevEnd = OVERLAP_START_MS - 5 * BAR_MS;
    const overlapEnd = OVERLAP_START_MS + OVERLAP_MS;
    const nextStart = overlapEnd + 3_000 + 5 * BAR_MS;
    const curve = curveFrom([
      { fromMs: 0, lufs: -6.0 }, // previous join territory (loud)
      { fromMs: prevEnd, lufs: -14.0 }, // clean outgoing solo
      { fromMs: OVERLAP_START_MS, lufs: -14.0 },
      { fromMs: overlapEnd + 3_000, lufs: -14.2 }, // clean incoming solo
      { fromMs: nextStart, lufs: -6.0 }, // next join territory (loud)
    ]);
    const check = evaluateJoinOutputLoudness(curve, {
      ...geometry,
      prevJoinOverlapEndMs: prevEnd,
      nextJoinOverlapStartMs: nextStart,
    });
    expect(check.preAnchor.windowMs).toBeLessThanOrEqual(5 * BAR_MS + 1);
    expect(check.postAnchor.windowMs).toBeLessThanOrEqual(5 * BAR_MS + 1);
    expect(check.preAnchor.medianLufs).toBeCloseTo(-14.0, 1);
    expect(check.postAnchor.medianLufs).toBeCloseTo(-14.2, 1);
    expect(check.endpointStepLu).toBeCloseTo(-0.2, 1);
    expect(check.status).toBe("pass");
    expect(check.reasons).toEqual([]);
  });
});
