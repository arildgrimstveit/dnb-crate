import {
  LEVEL_MATCH_GAIN_MAX_DB,
  LEVEL_MATCH_GAIN_MIN_DB,
  LEVEL_MATCH_GAIN_POLICY_VERSION,
  LOUDNESS_STEP_AIM_LU,
  LOUDNESS_STEP_VERIFY_BUDGET_LU,
} from "./constants.ts";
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

/**
 * L04 (19 October loudness investigation): sequence constraint solver.
 * solveSetGains above picks ONE common body reference from the original
 * body values and clamps each entry independently — on the incident pair
 * it missed the feasible -11.2 LUFS reference because -11.2 is a
 * headroom BOUNDARY, not an original body value. The sequence solver
 * instead models the chain directly:
 *
 * - each entry's gain interval [L_i + minGain_i, L_i + maxGain_i],
 *   intersected from the -6/+3 dB bounds, the per-source peak ceiling
 *   and any explicit pin;
 * - each ordinary join's ungained local difference d_i constrains the
 *   GAIN DIFFERENCE:  -budget - d_i <= g_(i+1) - g_i <= budget - d_i
 *   (a middle entry participates in BOTH neighboring joins);
 * - feasibility propagates along the whole chain, and the deterministic
 *   selection prefers (1) satisfying every hard constraint, (2) least
 *   boost and peak risk, (3) smallest changes from the body-match
 *   anchors.
 *
 * Infeasibility is an explainable result, never a clamped guess: the
 * blocking pin, peak bound, gain bound or local window is named.
 */

/** The boost ceiling from the level-match headroom policy — aligned
 * with production levelMatchGainDb (0 - truePeakDb) so the sequence
 * solver and the per-entry deriver clamp identically; L01 keeps ONE
 * resolved gain policy everywhere. */
const SEQUENCE_BOOST_PEAK_CEILING_DB = 0;

export type SequenceGainEntry = {
  id: string;
  /** Body reference level (LUFS) used for anchors; null = unknown. */
  bodyLufs: number | null;
  /** Whole-source true peak (dBFS); bounds boosts so the peaked source
   * cannot be pushed past the ceiling. */
  truePeakDb: number | null;
  /** An explicit user pin: the interval collapses to this value. */
  pinnedGainDb?: number | null;
  /** L04 planner integration: the gain the entry already carries. When
   * the body level is unknown, the selection anchors HERE (keeps the
   * current value) instead of the interval midpoint, so applying the
   * solver to an existing plan never invents a new gain for unknown
   * material. */
  currentGainDb?: number | null;
};

export type SequenceGainJoin = {
  /** Ungained local difference at the join: incoming local level minus
   * outgoing local level (the step that would play at zero gains).
   * Null = unknown local evidence: the constraint cannot be asserted. */
  ungainedDifferenceLu: number | null;
  /** Optional ungained cross-deck body difference: incoming native body
   * minus outgoing solo. When supplied, both the solo step AND the body
   * step must satisfy the budget simultaneously (L04). */
  bodyDifferenceLu?: number | null;
};

export type SequenceGainSolution = {
  status: "solved" | "unsatisfiable";
  policyVersion: number;
  gains: Array<{ id: string; gainDb: number; atBound: "none" | "min" | "max" | "pin" }>;
  joins: Array<{
    index: number;
    ungainedDifferenceLu: number | null;
    predictedStepLu: number | null;
    withinBudget: boolean | null;
  }>;
  /** Set when unsatisfiable: the exact blocking constraint. */
  blocking: {
    kind: "pin" | "peak-bound" | "gain-bound" | "local-window";
    entryIndex: number;
    joinIndex: number | null;
    detail: string;
  } | null;
  /** Entries whose evidence was unknown (constraints not asserted). */
  unknownEntries: number[];
  unknownJoins: number[];
};

export function solveSequenceGains(
  entries: SequenceGainEntry[],
  joins: SequenceGainJoin[],
  limits: {
    minGainDb?: number;
    maxGainDb?: number;
    /** Per-join absolute step budget (LU). Default 2 (L00 policy). */
    budgetLu?: number;
    /** Soft per-join step target (LU). Default 1 — the product aim the
     * selection pulls toward where the bounds allow. */
    aimLu?: number;
    /** Internal safety margin so rounded output still meets the budget. */
    roundingMarginDb?: number;
  } = {},
): SequenceGainSolution {
  const minGainDb = limits.minGainDb ?? LEVEL_MATCH_GAIN_MIN_DB;
  const maxGainDb = limits.maxGainDb ?? LEVEL_MATCH_GAIN_MAX_DB;
  const budgetLu = limits.budgetLu ?? LOUDNESS_STEP_VERIFY_BUDGET_LU;
  const aimLu = limits.aimLu ?? LOUDNESS_STEP_AIM_LU;
  // The margin TIGHTENS the working budget so the rounded (2-decimal)
  // output still meets the declared budget — rounding must never move a
  // safe solution over a bound.
  const margin = limits.roundingMarginDb ?? 0.05;
  const workingBudget = Math.max(0.01, budgetLu - margin);
  const policyVersion = LEVEL_MATCH_GAIN_POLICY_VERSION;
  const n = entries.length;
  const unknownEntries: number[] = [];
  const unknownJoins: number[] = [];

  // Per-entry feasible intervals.
  const lo = new Array<number>(n);
  const hi = new Array<number>(n);
  const atBoundBase = new Array<"none" | "min" | "max" | "pin">(n).fill("none");
  for (let i = 0; i < n; i += 1) {
    const entry = entries[i]!;
    if (entry.pinnedGainDb != null && Number.isFinite(entry.pinnedGainDb)) {
      lo[i] = entry.pinnedGainDb;
      hi[i] = entry.pinnedGainDb;
      atBoundBase[i] = "pin";
      continue;
    }
    let entryMax = maxGainDb;
    if (entry.truePeakDb != null && Number.isFinite(entry.truePeakDb)) {
      entryMax = Math.min(entryMax, SEQUENCE_BOOST_PEAK_CEILING_DB - entry.truePeakDb);
    }
    lo[i] = minGainDb;
    hi[i] = entryMax;
    if (minGainDb > entryMax + 1e-9) {
      // An empty interval BEFORE any join constraint: the entry's own
      // bounds conflict (a pin outside the feasible range, or a source
      // peak demanding more attenuation than the -6 dB floor allows).
      return {
        status: "unsatisfiable",
        policyVersion,
        gains: [],
        joins: [],
        blocking: {
          kind: entry.pinnedGainDb != null ? "pin" : "peak-bound",
          entryIndex: i,
          joinIndex: null,
          detail:
            entry.pinnedGainDb != null
              ? `pinned gain ${entry.pinnedGainDb} dB lies outside the feasible interval [${minGainDb.toFixed(2)}, ${entryMax.toFixed(2)}]`
              : `source true peak ${entry.truePeakDb} dBTP demands more attenuation than the ${minGainDb} dB floor`,
        },
        unknownEntries,
        unknownJoins,
      };
    }
  }

  // Join constraints as difference bounds on gain pairs.
  const cLo = new Array<number | null>(Math.max(0, n - 1)).fill(null);
  const cHi = new Array<number | null>(Math.max(0, n - 1)).fill(null);
  for (let i = 0; i + 1 < n; i += 1) {
    const d = joins[i]?.ungainedDifferenceLu;
    const b = joins[i]?.bodyDifferenceLu;
    const hasD = d != null && Number.isFinite(d);
    const hasB = b != null && Number.isFinite(b);
    if (!hasD && !hasB) {
      unknownJoins.push(i);
      continue;
    }
    let joinLo = Number.NEGATIVE_INFINITY;
    let joinHi = Number.POSITIVE_INFINITY;
    if (hasD) {
      joinLo = Math.max(joinLo, -workingBudget - d);
      joinHi = Math.min(joinHi, workingBudget - d);
    }
    if (hasB) {
      joinLo = Math.max(joinLo, -workingBudget - b);
      joinHi = Math.min(joinHi, workingBudget - b);
    }
    if (joinLo > joinHi + 1e-9) {
      return {
        status: "unsatisfiable",
        policyVersion,
        gains: [],
        joins: [],
        blocking: {
          kind: "local-window",
          entryIndex: i + 1,
          joinIndex: i,
          detail: `join ${i} solo (${d}) and body (${b}) differences exceed static gain feasibility under the ${budgetLu} LU budget`,
        },
        unknownEntries,
        unknownJoins,
      };
    }
    cLo[i] = joinLo;
    cHi[i] = joinHi;
  }
  // Entries with no body level cannot be anchored, but their bounds and
  // joins still participate.
  for (let i = 0; i < n; i += 1) {
    if (entries[i]!.bodyLufs == null) {
      unknownEntries.push(i);
    }
  }

  // Feasibility propagation: forward and backward passes to a fixed
  // point (bounded — each pass either tightens or terminates).
  const blockerFor = (i: number, joinIndex: number | null): SequenceGainSolution["blocking"] => {
    const pinned = atBoundBase[i] === "pin";
    const entry = entries[i]!;
    const entryHi = hi[i] ?? 0;
    const entryLo = lo[i] ?? 0;
    const peakLimited =
      !pinned &&
      entry.truePeakDb != null &&
      entryHi <= SEQUENCE_BOOST_PEAK_CEILING_DB - entry.truePeakDb + 1e-9;
    return {
      kind: pinned
        ? "pin"
        : peakLimited
          ? "peak-bound"
          : joinIndex != null
            ? "local-window"
            : "gain-bound",
      entryIndex: i,
      joinIndex,
      detail:
        joinIndex != null
          ? `join ${joinIndex} constraint empties entry ${i}'s gain interval [${entryLo.toFixed(2)}, ${entryHi.toFixed(2)}]`
          : `entry ${i}'s gain interval is empty [${entryLo.toFixed(2)}, ${entryHi.toFixed(2)}]`,
    };
  };
  for (let pass = 0; pass <= n + 2; pass += 1) {
    let changed = false;
    for (let i = 0; i + 1 < n; i += 1) {
      if (cLo[i] == null || cHi[i] == null) {
        continue;
      }
      const nloNext = lo[i]! + cLo[i]!;
      const nhiNext = hi[i]! + cHi[i]!;
      if (nloNext > lo[i + 1]!) {
        lo[i + 1] = nloNext;
        changed = true;
      }
      if (nhiNext < hi[i + 1]!) {
        hi[i + 1] = nhiNext;
        changed = true;
      }
      const nloPrev = lo[i + 1]! - cHi[i]!;
      const nhiPrev = hi[i + 1]! - cLo[i]!;
      if (nloPrev > lo[i]!) {
        lo[i] = nloPrev;
        changed = true;
      }
      if (nhiPrev < hi[i]!) {
        hi[i] = nhiPrev;
        changed = true;
      }
      if (lo[i]! > hi[i]! + 1e-9) {
        return {
          status: "unsatisfiable",
          policyVersion,
          gains: [],
          joins: [],
          blocking: blockerFor(i, i),
          unknownEntries,
          unknownJoins,
        };
      }
      if (lo[i + 1]! > hi[i + 1]! + 1e-9) {
        return {
          status: "unsatisfiable",
          policyVersion,
          gains: [],
          joins: [],
          blocking: blockerFor(i + 1, i),
          unknownEntries,
          unknownJoins,
        };
      }
    }
    if (!changed) {
      break;
    }
  }

  // Deterministic selection: start from the body-match anchors (median
  // reference over known bodies), clamped to the feasible intervals.
  // Two repair phases, each moving the LATER entry of a violating join
  // first (deterministic order):
  //   1. the AIM phase pulls every join step toward the 1 LU product
  //      target where the bounds allow (bounded movement, never outside
  //      the feasible intervals);
  //   2. the BUDGET phase re-asserts the configured hard constraints, so any
  //      aim movement that strained a NEIGHBORING join is repaired
  //      before the final check.
  const knownBodies = entries
    .map((entry) => entry.bodyLufs)
    .filter((value): value is number => value != null && Number.isFinite(value))
    .sort((a, b) => a - b);
  const reference =
    knownBodies.length === 0
      ? null
      : knownBodies.length % 2 === 1
        ? knownBodies[(knownBodies.length - 1) / 2]!
        : (knownBodies[knownBodies.length / 2 - 1]! + knownBodies[knownBodies.length / 2]!) / 2;
  const g = new Array<number>(n);
  for (let i = 0; i < n; i += 1) {
    const entry = entries[i]!;
    const anchor =
      entry.bodyLufs != null && reference != null
        ? reference - entry.bodyLufs
        : (entry.currentGainDb ?? (lo[i]! + hi[i]!) / 2);
    g[i] = Math.min(hi[i]!, Math.max(lo[i]!, anchor));
  }
  const EPS = 1e-9;
  const repairAim = (budget: number) => {
    for (let pass = 0; pass <= 4 * n + 8; pass += 1) {
      let repaired = false;
      for (let i = 0; i + 1 < n; i += 1) {
        if (cLo[i] == null || cHi[i] == null) {
          continue;
        }
        const d = joins[i]!.ungainedDifferenceLu;
        if (d == null || !Number.isFinite(d)) {
          continue;
        }
        const targetLo = Math.max(cLo[i]!, -budget - d);
        const targetHi = Math.min(cHi[i]!, budget - d);
        if (targetLo > targetHi + EPS) {
          continue;
        }
        const delta = g[i + 1]! - g[i]!;
        if (delta > targetHi + EPS) {
          // Rise across the join too large: lower g_(i+1) first, then raise g_i.
          const excess = delta - targetHi;
          const roomNext = g[i + 1]! - lo[i + 1]!;
          const moveNext = Math.min(excess, roomNext);
          g[i + 1]! -= moveNext;
          const rest = excess - moveNext;
          if (rest > EPS) {
            g[i] = Math.min(hi[i]!, g[i]! + rest);
          }
          repaired = true;
        } else if (delta < targetLo - EPS) {
          // Drop across the join too large: raise g_(i+1) first, then lower g_i.
          const deficit = targetLo - delta;
          const roomNext = hi[i + 1]! - g[i + 1]!;
          const moveNext = Math.min(deficit, roomNext);
          g[i + 1]! += moveNext;
          const rest = deficit - moveNext;
          if (rest > EPS) {
            g[i] = Math.max(lo[i]!, g[i]! - rest);
          }
          repaired = true;
        }
      }
      if (!repaired) {
        break;
      }
    }
  };
  repairAim(aimLu);
  // Exact O(n) forward projection over the arc-consistent feasible chain
  // [lo[i], hi[i]]: because propagation reached a fixed point on this
  // path graph, every step interval [max(lo[i+1], g[i]+cLo[i]),
  // min(hi[i+1], g[i]+cHi[i])] is guaranteed non-empty, so a single sweep
  // satisfies EVERY hard constraint without iterative oscillation.
  g[0] = Math.min(hi[0]!, Math.max(lo[0]!, g[0]!));
  for (let i = 0; i + 1 < n; i += 1) {
    if (cLo[i] == null || cHi[i] == null) {
      g[i + 1] = Math.min(hi[i + 1]!, Math.max(lo[i + 1]!, g[i + 1]!));
      continue;
    }
    const stepLo = Math.max(lo[i + 1]!, g[i]! + cLo[i]!);
    const stepHi = Math.min(hi[i + 1]!, g[i]! + cHi[i]!);
    g[i + 1] = Math.min(stepHi, Math.max(stepLo, g[i + 1]!));
  }

  // Final rounding: never round a gain ABOVE a max bound (a safe
  // solution must not cross a peak cap), then verify every constraint
  // strictly against budgetLu (workingBudget already holds the rounding margin).
  const rounded = g.map((value, i) => {
    const r = Number(value.toFixed(2));
    if (r > hi[i]! + 1e-9) {
      return Number((Math.floor(hi[i]! * 100) / 100).toFixed(2));
    }
    if (r < lo[i]! - 1e-9) {
      return Number((Math.ceil(lo[i]! * 100) / 100).toFixed(2));
    }
    return r;
  });
  const joinOutcomes: SequenceGainSolution["joins"] = [];
  let allWithin: boolean | null = true;
  for (let i = 0; i + 1 < n; i += 1) {
    const d = joins[i]?.ungainedDifferenceLu;
    const b = joins[i]?.bodyDifferenceLu;
    const hasD = d != null && Number.isFinite(d);
    const hasB = b != null && Number.isFinite(b);
    if (!hasD && !hasB) {
      joinOutcomes.push({
        index: i,
        ungainedDifferenceLu: null,
        predictedStepLu: null,
        withinBudget: null,
      });
      continue;
    }
    const gainDelta = rounded[i + 1]! - rounded[i]!;
    const step = hasD ? Number((d + gainDelta).toFixed(2)) : null;
    const bodyStep = hasB ? Number((b + gainDelta).toFixed(2)) : null;
    const withinSolo = step == null || Math.abs(step) <= budgetLu + 1e-9;
    const withinBody = bodyStep == null || Math.abs(bodyStep) <= budgetLu + 1e-9;
    const within = withinSolo && withinBody;
    if (!within) {
      allWithin = false;
    }
    joinOutcomes.push({
      index: i,
      ungainedDifferenceLu: hasD ? d : null,
      predictedStepLu: step,
      withinBudget: within,
    });
  }
  if (allWithin === false) {
    // The repair loop exhausted the intervals without satisfying every
    // join: report the first violating join as the blocker.
    const violating = joinOutcomes.find((join) => join.withinBudget === false)!;
    return {
      status: "unsatisfiable",
      policyVersion,
      gains: [],
      joins: joinOutcomes,
      blocking: {
        kind: "local-window",
        entryIndex: violating.index + 1,
        joinIndex: violating.index,
        detail: `join ${violating.index} cannot meet the ${budgetLu} LU budget within the gain bounds: predicted step ${violating.predictedStepLu} LU`,
      },
      unknownEntries,
      unknownJoins,
    };
  }
  return {
    status: "solved",
    policyVersion,
    gains: rounded.map((gainDb, i) => ({
      id: entries[i]!.id,
      gainDb,
      atBound:
        atBoundBase[i] === "pin"
          ? "pin"
          : Math.abs(gainDb - lo[i]!) <= 0.011
            ? "min"
            : Math.abs(gainDb - hi[i]!) <= 0.011
              ? "max"
              : "none",
    })),
    joins: joinOutcomes,
    blocking: null,
    unknownEntries,
    unknownJoins,
  };
}
