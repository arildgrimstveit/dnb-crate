import type { GridPhaseInterval, GridPhaseIntervalState } from "@dnb-crate/domain";

export type LocalTimingSummary = {
  state: GridPhaseIntervalState;
  /** Fraction of `[startMs, endMs)` covered by non-insufficient intervals (0..1),
   * or null when no interval data exists. */
  coverage: number | null;
  /** Largest absolute phase offset (ms) across covered measured intervals, or null. */
  worstOffsetMs: number | null;
  /** Confidence in `[0, 1]` when measured (`agree` -> high, `disagree` -> low),
   * or null when insufficient/unknown (unknown stays unknown). */
  confidence: number | null;
};

/**
 * W2.2: evaluate local timing confidence over an exact source interval
 * `[startMs, endMs)` from DSP 3.14's contiguous 8-bar `gridPhaseIntervals`.
 * Distinguishes:
 *   - `agree`: measured drum evidence agrees with the stored grid
 *   - `disagree`: at least one overlapping interval disagrees decisively
 *   - `insufficient`: missing intervals or too little drum energy (abstains)
 */
export function localTimingConfidence(
  intervals: readonly GridPhaseInterval[] | null | undefined,
  startMs: number,
  endMs: number,
): LocalTimingSummary {
  const spanMs = endMs - startMs;
  if (!intervals || intervals.length === 0 || !(spanMs > 0)) {
    return { state: "insufficient", coverage: null, worstOffsetMs: null, confidence: null };
  }
  let measuredOverlapMs = 0;
  let agreeOverlapMs = 0;
  let disagreeOverlapMs = 0;
  let worstOffsetMs: number | null = null;
  for (const iv of intervals) {
    const overlap = Math.min(endMs, iv.endMs) - Math.max(startMs, iv.startMs);
    if (overlap <= 0) continue;
    if (iv.state === "insufficient") continue;
    measuredOverlapMs += overlap;
    const absOff = Math.abs(iv.offsetMs);
    if (worstOffsetMs == null || absOff > worstOffsetMs) {
      worstOffsetMs = absOff;
    }
    if (iv.state === "disagree") {
      disagreeOverlapMs += overlap;
    } else {
      agreeOverlapMs += overlap;
    }
  }
  const coverage = Number(Math.min(1, measuredOverlapMs / spanMs).toFixed(3));
  if (measuredOverlapMs <= 0 || coverage < 0.25) {
    return { state: "insufficient", coverage, worstOffsetMs, confidence: null };
  }
  if (disagreeOverlapMs > 0) {
    const agreeShare = agreeOverlapMs / measuredOverlapMs;
    return {
      state: "disagree",
      coverage,
      worstOffsetMs,
      confidence: Number(Math.max(0, Math.min(0.45, agreeShare * 0.45)).toFixed(3)),
    };
  }
  const offsetPenalty = worstOffsetMs != null ? Math.min(0.25, (worstOffsetMs / 40) * 0.25) : 0;
  return {
    state: "agree",
    coverage,
    worstOffsetMs,
    confidence: Number(Math.max(0.5, 1 - offsetPenalty).toFixed(3)),
  };
}

/** Combine outgoing and incoming overlap timing summaries for one join. */
export function pairLocalTimingConfidence(
  outgoing: LocalTimingSummary,
  incoming: LocalTimingSummary,
): {
  state: GridPhaseIntervalState;
  confidence: number | null;
  coverage: number | null;
} {
  const state: GridPhaseIntervalState =
    outgoing.state === "disagree" || incoming.state === "disagree"
      ? "disagree"
      : outgoing.state === "agree" && incoming.state === "agree"
        ? "agree"
        : "insufficient";
  const coverage =
    outgoing.coverage != null && incoming.coverage != null
      ? Number(Math.min(outgoing.coverage, incoming.coverage).toFixed(3))
      : null;
  const confidence =
    outgoing.confidence != null && incoming.confidence != null
      ? Number(Math.min(outgoing.confidence, incoming.confidence).toFixed(3))
      : null;
  return { state, confidence, coverage };
}
