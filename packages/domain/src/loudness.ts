import { LEVEL_MATCH_GAIN_MAX_DB, LEVEL_MATCH_GAIN_MIN_DB } from "./constants.ts";
import type { TimeIndexedLoudness } from "./analysis-contracts.ts";

/**
 * Q04 (12 October roadmap): window-aware loudness reading and the joint
 * attenuate-first gain solver. Both are PURE domain functions over the
 * stored TimeIndexedLoudness series - the sections that will actually
 * play, not whole-track integrated values, and never normalized RMS
 * substituted for perceptual loudness.
 */

/**
 * L02: short-term values at or below this level are the meter's numeric
 * floor, not signal. Real FFmpeg builds print `-inf` for silence (parsed
 * to null), but some emit very negative finite numbers instead; those
 * must not enter medians or count as valid coverage.
 */
export const LUFS_METER_FLOOR = -70;

/** L02: the ebur128 short-term window is 3 s; series-leading frames carry
 * the meter's fill history rather than 3 s of real signal, so windows
 * reading the first 3 s of a series cannot claim full validity. */
export const SHORT_TERM_WARMUP_MS = 3_000;

/** L02: a finite, above-floor short-term reading. */
export function isValidShortTermLufs(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > LUFS_METER_FLOOR;
}

/** Representative short-term loudness over a SOURCE-time window of the
 * series. Frames are the 100 ms hops; the window [startMs, endMs) maps to
 * frames by hop. Returns null when the window has no valid (non-silent,
 * above-floor) frames - unknown stays unknown.
 *
 * L02: `coverage` is measured against the REQUESTED interval, not the
 * array overlap — a 60-second request backed by one second of stored
 * data now reports ~1/60, never 100%. When the source's measured
 * duration is known and shorter than the request, the request is bounded
 * by the source (asking past the end of a file is not missing evidence).
 * Warm-up frames (the first 3 s of the meter's fill history) never enter
 * the median. */
export function windowShortTermLoudness(
  series: Pick<
    TimeIndexedLoudness,
    "hopMs" | "shortTermLufs" | "firstFrameMs" | "sourceDurationMs"
  >,
  window: { startMs: number; endMs: number },
): {
  medianLufs: number;
  p10Lufs: number;
  p90Lufs: number;
  coverage: number;
  frameCount: number;
  /** L02: frames the requested interval actually spans (bounded by the
   * measured source duration when known). The coverage denominator. */
  requestedFrameCount: number;
} | null {
  const hopMs = series.hopMs > 0 ? series.hopMs : 100;
  const firstFrameMs = series.firstFrameMs ?? 0;
  // Frame i sits at SOURCE time firstFrameMs + i*hopMs; a pass that
  // starts mid-file (windowed measurement) must not misalign indices.
  const first = Math.max(0, Math.ceil((window.startMs - firstFrameMs) / hopMs));
  const lastExcl = Math.min(
    series.shortTermLufs.length,
    Math.ceil((window.endMs - firstFrameMs) / hopMs),
  );
  // The meter's warm-up region: frames whose SOURCE time is within the
  // first 3 s of the measured pass carry fill history, not signal. A
  // series whose ENTIRE span is shorter than the warm-up window (a very
  // short source or a tiny fixture) has no post-warm-up region to
  // protect — its frames stay usable and coverage accounting still
  // bounds any claim built on them.
  const seriesSpanMs = series.shortTermLufs.length * hopMs;
  const warmupFrames =
    seriesSpanMs <= SHORT_TERM_WARMUP_MS
      ? 0
      : Math.max(0, Math.ceil((SHORT_TERM_WARMUP_MS - firstFrameMs) / hopMs));
  const values: number[] = [];
  for (let i = first; i < lastExcl; i += 1) {
    if (i < warmupFrames) {
      continue;
    }
    const value = series.shortTermLufs[i];
    if (isValidShortTermLufs(value)) {
      values.push(value);
    }
  }
  if (values.length === 0) {
    return null;
  }
  const boundedEndMs =
    series.sourceDurationMs != null && series.sourceDurationMs > 0
      ? Math.min(window.endMs, series.sourceDurationMs)
      : window.endMs;
  const requestedFrameCount = Math.max(
    0,
    Math.ceil(boundedEndMs / hopMs) - Math.max(0, Math.ceil(window.startMs / hopMs)),
  );
  values.sort((a, b) => a - b);
  const quantile = (q: number): number =>
    values[Math.min(values.length - 1, Math.floor(q * values.length))]!;
  return {
    medianLufs: quantile(0.5),
    p10Lufs: quantile(0.1),
    p90Lufs: quantile(0.9),
    coverage: requestedFrameCount === 0 ? 1 : Math.min(1, values.length / requestedFrameCount),
    frameCount: Math.max(0, lastExcl - first),
    requestedFrameCount,
  };
}

/** L02: version of the loudness-evidence completeness/freshness policy.
 * Stored rows do not carry this yet; the assessment recomputes on read,
 * so bumping the version invalidates every row's "usable" verdict the
 * next time evidence is checked (independent of DSP freshness). */
export const LOUDNESS_EVIDENCE_POLICY_VERSION = 1;

export type LoudnessEvidenceAssessment = {
  status: "usable" | "missing" | "stale" | "invalid";
  reason: string | null;
  policyVersion: number;
};

/**
 * L02 (19 October loudness investigation): is the stored time-indexed
 * loudness row USABLE evidence for this source? This check is
 * independent of DSP-current status — the incident catalog was DSP
 * 3.13.0-current with ZERO loudness rows for 642 tracks, so "DSP is
 * fresh" can never imply "loudness is fresh".
 *
 * - missing: no row at all.
 * - invalid: the row is an empty/failed measurement (no frames, no valid
 *   short-term values) — an empty failed measurement can never become
 *   current evidence.
 * - stale: the row was measured over different bytes (content hash) or a
 *   different meter identity.
 * - usable: none of the above.
 */
export function assessLoudnessEvidence(
  row:
    | (Pick<TimeIndexedLoudness, "frameCount" | "shortTermLufs" | "sourceIdentity"> & {
        contentHash?: string | null;
      })
    | null,
  context: { contentHash?: string | null; meterIdentity?: string | null } = {},
): LoudnessEvidenceAssessment {
  const policyVersion = LOUDNESS_EVIDENCE_POLICY_VERSION;
  if (row == null) {
    return { status: "missing", reason: "no stored loudness series", policyVersion };
  }
  const validFrames = row.shortTermLufs.filter((value) => isValidShortTermLufs(value)).length;
  if (row.frameCount === 0 || row.shortTermLufs.length === 0 || validFrames === 0) {
    return {
      status: "invalid",
      reason: "stored series is empty or has no valid short-term frames (failed measurement)",
      policyVersion,
    };
  }
  const storedHash = row.contentHash ?? null;
  if (context.contentHash != null && storedHash != null && storedHash !== context.contentHash) {
    return {
      status: "stale",
      reason: `measured content hash ${storedHash.slice(0, 12)} differs from current ${context.contentHash.slice(0, 12)}`,
      policyVersion,
    };
  }
  if (
    context.meterIdentity != null &&
    row.sourceIdentity != null &&
    row.sourceIdentity !== context.meterIdentity
  ) {
    return {
      status: "stale",
      reason: `meter identity changed (stored ${row.sourceIdentity}, current ${context.meterIdentity})`,
      policyVersion,
    };
  }
  return { status: "usable", reason: null, policyVersion };
}

export type SetGainEntry = {
  id: string;
  /** Window body short-term loudness (LUFS); null = unknown (passthrough). */
  bodyShortTermLufs: number | null;
  /** Whole-source true peak (dBFS); boosts are additionally capped so the
   * peaked source cannot be pushed past the ceiling. */
  truePeakDb: number | null;
  /** Current gain (dB), retained for unknown entries. */
  currentGainDb: number;
};

export type SetGainSolution = {
  /** The common body reference the solver selected (LUFS); null when no
   * entry carried loudness. */
  referenceLufs: number | null;
  gains: Array<{ id: string; gainDb: number; residualLufs: number; matched: boolean }>;
  /** Total boost dB applied - the attenuate-first objective minimizes it. */
  totalBoostDb: number;
};

/** The true-peak ceiling boosts must respect (dBFS), matching the
 * historical level-match headroom policy. */
const BOOST_PEAK_CEILING_DB = -0.1;

/**
 * Q04 joint gain solver: choose ONE common body reference and per-entry
 * gains within the declared limits, PREFERRING ATTENUATION - the roadmap's
 * reproduced policy failure was a hot (-10 LUFS) track pinned at 0 dB
 * while the quiet track's boost was capped, leaving a 5.9 LU planned
 * difference. The solver instead lets the loud track come DOWN to meet
 * the quiet one whenever the limits allow.
 *
 * Objective, in order: (1) fewest infeasible entries (clamped residuals),
 * (2) least total boost, (3) least total |residual|. Entries without
 * loudness pass their current gain through, matched: false.
 */
export function solveSetGains(
  entries: SetGainEntry[],
  limits: { minGainDb?: number; maxGainDb?: number } = {},
): SetGainSolution {
  const minGainDb = limits.minGainDb ?? LEVEL_MATCH_GAIN_MIN_DB;
  const maxGainDb = limits.maxGainDb ?? LEVEL_MATCH_GAIN_MAX_DB;
  const unknown = entries.filter((entry) => entry.bodyShortTermLufs == null);
  const known = entries.filter(
    (entry): entry is SetGainEntry & { bodyShortTermLufs: number } =>
      entry.bodyShortTermLufs != null,
  );
  const solveFor = (referenceLufs: number) => {
    const gains = entries.map((entry) => {
      if (entry.bodyShortTermLufs == null) {
        return { id: entry.id, gainDb: entry.currentGainDb, residualLufs: 0, matched: false };
      }
      const desired = referenceLufs - entry.bodyShortTermLufs;
      let effectiveMax = maxGainDb;
      if (entry.truePeakDb != null) {
        effectiveMax = Math.min(effectiveMax, BOOST_PEAK_CEILING_DB - entry.truePeakDb);
      }
      const gainDb = Math.round(Math.min(effectiveMax, Math.max(minGainDb, desired)) * 10) / 10;
      return {
        id: entry.id,
        gainDb,
        residualLufs: Number((desired - gainDb).toFixed(2)),
        matched: true,
      };
    });
    const infeasible = gains.filter((g) => g.matched && Math.abs(g.residualLufs) > 0.05).length;
    const totalBoostDb =
      Math.round(
        gains.reduce((sum, g) => sum + (g.matched && g.gainDb > 0 ? g.gainDb : 0), 0) * 10,
      ) / 10;
    const totalAbsResidual =
      Math.round(gains.reduce((sum, g) => sum + Math.abs(g.residualLufs), 0) * 100) / 100;
    return { gains, infeasible, totalBoostDb, totalAbsResidual };
  };
  if (known.length === 0) {
    return {
      referenceLufs: null,
      gains: unknown.map((entry) => ({
        id: entry.id,
        gainDb: entry.currentGainDb,
        residualLufs: 0,
        matched: false,
      })),
      totalBoostDb: 0,
    };
  }
  // Candidate references: every known body value (attenuation to the
  // quiet end and everything between are covered by these extremes).
  let best: ({ referenceLufs: number } & ReturnType<typeof solveFor>) | null = null;
  for (const candidate of known) {
    const solved = solveFor(candidate.bodyShortTermLufs);
    if (
      best == null ||
      solved.infeasible < best.infeasible ||
      (solved.infeasible === best.infeasible &&
        (solved.totalBoostDb < best.totalBoostDb ||
          (solved.totalBoostDb === best.totalBoostDb &&
            solved.totalAbsResidual < best.totalAbsResidual)))
    ) {
      best = { referenceLufs: candidate.bodyShortTermLufs, ...solved };
    }
  }
  const chosen = best!;
  return {
    referenceLufs: chosen.referenceLufs,
    gains: chosen.gains,
    totalBoostDb: chosen.totalBoostDb,
  };
}
