import {
  LEVEL_MATCH_GAIN_MAX_DB,
  LEVEL_MATCH_GAIN_MIN_DB,
  LOUDNESS_STEP_VERIFY_BUDGET_LU,
  PLANNER_GROOVE_STRUCTURAL_CONFLICT_GAP,
  RENDER_CHECK_RESIDUAL_FAIL_MS,
  chooseMixIntent,
  defaultLowHandoverBar,
  hashSeed,
  outputToSourceMs,
  phraseDurationMs,
  windowShortTermLoudness,
  type GridPhaseInterval,
  type PhraseBarCount,
  type SetPlanEntry,
} from "@dnb-crate/domain";

import { localTimingConfidence, pairLocalTimingConfidence } from "./local-timing.ts";

import {
  buildJoinLoudnessProfile,
  type JoinLoudnessProfile,
  type ProfileSeries,
} from "./loudness-profile.ts";
import { predictJoinResidualMs } from "./predicted-residual.ts";
import { isEnergyDeathContinuity, structuralGrooveConflict } from "./shared.ts";
import {
  bakeWindowAlignment,
  planPhraseWindow,
  type PhraseWindow,
  type WindowTrack,
} from "./windows.ts";
import { enumeratePhraseWindowCandidates } from "./window-candidates.ts";

export const PLANNER_JOIN_MAX_CANDIDATES = 16;
export const PLANNER_JOIN_MAX_BAKES = 12;
export const PLANNER_JOIN_NEAR_BEST_MARGIN = 0.08;
export const COMBINED_OVERLAP_EXCURSION_LU = 3;
/**
 * Two-band unity-sum power shares for DnB phrase_mix/bass_swap blends
 * (220 Hz crossover): only one deck carries the low band (<220 Hz) at any
 * bar while mids/highs crossfade smoothly, so `wOut + wIn === 1.0` holds
 * identically across the overlap with zero artificial mid-blend boost.
 */
const LOW_BAND_POWER_SHARE = 0.44;
const HIGH_BAND_POWER_SHARE = 1 - LOW_BAND_POWER_SHARE;
const DRUMMED_HEAD_FLOOR = 0.1;

export type JoinCandidateTrack = WindowTrack & {
  analysis?:
    | (NonNullable<WindowTrack["analysis"]> & {
        truePeakDb?: number | null;
        descriptors?: {
          grooveSyncopation?: number | null;
          gridPhaseIntervals?: GridPhaseInterval[] | null;
          bars?: { syncopation?: Array<number | null> | null } | null;
        } | null;
      })
    | null;
};

export type JoinCandidateRejectionReason =
  | "OUT_OF_BOUNDS"
  | "PREDICTED_RESIDUAL"
  | "GROOVE_CONFLICT"
  | "ENERGY_DEATH"
  | "LOUDNESS_INFEASIBLE"
  | "OVERLAP_EXCURSION";

export type JoinCandidateDiagnostics = {
  evaluated: number;
  baked: number;
  rejectedByReason: Partial<Record<JoinCandidateRejectionReason, number>>;
  nearBest: number;
  chosenKey: string | null;
  predictedResidualMs: number | null;
  combinedOverlapExcursionLu: number | null;
  pairLoudnessFeasible: boolean | null;
};

export type JoinCandidateSelection = {
  window: PhraseWindow;
  diagnostics: JoinCandidateDiagnostics;
  /** True when at least one candidate cleared all hard gates (residual,
   * groove, continuity, pair loudness, and overlap excursion). */
  allHardGatesPassed: boolean;
};

export type JoinCandidateMemo = Map<string, JoinCandidateSelection>;

/**
 * Check whether ANY pair of static gains within `[-6, +3] dB` capped by each
 * deck's true peak ceiling (`0 - truePeakDb`) can keep the local handover
 * step inside the verification budget, reserving the solver's rounding margin.
 */
export function pairLoudnessFeasible(input: {
  outgoingSoloLufs: number | null;
  incomingSoloLufs: number | null;
  outgoingTruePeakDb: number | null;
  incomingTruePeakDb: number | null;
  budgetLu?: number;
}): {
  feasible: boolean;
  suggestedOutGainDb: number;
  suggestedInGainDb: number;
  bestStepLu: number;
} | null {
  if (input.outgoingSoloLufs == null || input.incomingSoloLufs == null) {
    return null;
  }
  const budget = input.budgetLu ?? LOUDNESS_STEP_VERIFY_BUDGET_LU;
  const outHi =
    input.outgoingTruePeakDb != null && Number.isFinite(input.outgoingTruePeakDb)
      ? Math.min(LEVEL_MATCH_GAIN_MAX_DB, -input.outgoingTruePeakDb)
      : LEVEL_MATCH_GAIN_MAX_DB;
  const inHi =
    input.incomingTruePeakDb != null && Number.isFinite(input.incomingTruePeakDb)
      ? Math.min(LEVEL_MATCH_GAIN_MAX_DB, -input.incomingTruePeakDb)
      : LEVEL_MATCH_GAIN_MAX_DB;
  const outLo = LEVEL_MATCH_GAIN_MIN_DB;
  const inLo = LEVEL_MATCH_GAIN_MIN_DB;
  if (outLo > outHi + 1e-9 || inLo > inHi + 1e-9) {
    return {
      feasible: false,
      suggestedOutGainDb: outLo,
      suggestedInGainDb: inLo,
      bestStepLu: Number.POSITIVE_INFINITY,
    };
  }
  // Effective levels: outLevel in [outSolo + outLo, outSolo + outHi],
  // inLevel in [inSolo + inLo, inSolo + inHi].
  const outMin = input.outgoingSoloLufs + outLo;
  const outMax = input.outgoingSoloLufs + outHi;
  const inMin = input.incomingSoloLufs + inLo;
  const inMax = input.incomingSoloLufs + inHi;
  // Minimum achievable |inLevel - outLevel|:
  let bestStepLu = 0;
  let suggestedOutGainDb = Math.min(outHi, Math.max(outLo, 0));
  let suggestedInGainDb = Math.min(inHi, Math.max(inLo, 0));
  if (inMax < outMin) {
    bestStepLu = inMax - outMin; // negative (drop)
    suggestedOutGainDb = outLo;
    suggestedInGainDb = inHi;
  } else if (inMin > outMax) {
    bestStepLu = inMin - outMax; // positive (rise)
    suggestedOutGainDb = outHi;
    suggestedInGainDb = inLo;
  } else {
    // Intervals overlap: pick the highest common level (least attenuation,
    // capped at <= 0 dB boost when possible).
    const commonHi = Math.min(outMax, inMax);
    const commonLo = Math.max(outMin, inMin);
    const target = Math.max(
      commonLo,
      Math.min(commonHi, Math.min(input.outgoingSoloLufs, input.incomingSoloLufs)),
    );
    suggestedOutGainDb = Math.min(outHi, Math.max(outLo, target - input.outgoingSoloLufs));
    suggestedInGainDb = Math.min(inHi, Math.max(inLo, target - input.incomingSoloLufs));
    bestStepLu =
      input.incomingSoloLufs + suggestedInGainDb - (input.outgoingSoloLufs + suggestedOutGainDb);
  }
  return {
    feasible: Math.abs(bestStepLu) <= budget - 0.05,
    suggestedOutGainDb: Number(suggestedOutGainDb.toFixed(2)),
    suggestedInGainDb: Number(suggestedInGainDb.toFixed(2)),
    bestStepLu: Number(bestStepLu.toFixed(2)),
  };
}

export function effectiveLowHandoverFrac(input: {
  barCount: number;
  phraseShape?: "complementary" | "sequential" | "landing" | null;
  exitKind?: string | null;
  lowHandoverBar?: number | null;
  mixInMs?: number | null;
  incomingDropMs?: number | null;
  barMs?: number | null;
  transitionType?: string | null;
}): number {
  const bars = Math.max(1, input.barCount);
  if (input.phraseShape === "landing" || input.exitKind === "dropLanding") {
    if (
      input.incomingDropMs != null &&
      input.mixInMs != null &&
      input.barMs != null &&
      input.barMs > 0
    ) {
      const dropBar = (input.incomingDropMs - input.mixInMs) / input.barMs;
      if (Number.isFinite(dropBar) && dropBar > 0.5) {
        return Math.min(1, Math.max(0.5, dropBar / bars));
      }
    }
    return 1;
  }
  if (
    input.lowHandoverBar != null &&
    Number.isFinite(input.lowHandoverBar) &&
    input.lowHandoverBar > 0
  ) {
    return Math.min(1, Math.max(0.1, input.lowHandoverBar / bars));
  }
  if (input.transitionType === "bass_swap") {
    return 0.5;
  }
  const intent = chooseMixIntent({
    phraseShape: input.phraseShape ?? undefined,
    exitKind: input.exitKind ?? undefined,
  });
  const clampedBars: PhraseBarCount = bars >= 32 ? 32 : bars >= 16 ? 16 : 8;
  return defaultLowHandoverBar(clampedBars, intent) / clampedBars;
}

/**
 * Predict bar-by-bar blended overlap excursion beyond ±3 LU outside the
 * endpoint envelope (matching L05's overlap hole/swell gate). Uses power-sum
 * approximation of both decks under the complementary phrase-mix crossfade so
 * a quiet incoming intro underneath a full outgoing deck is NOT falsely
 * flagged, while a simultaneous valley (the -3.2..-9.1 LU holes in the W1.8
 * baseline) IS caught before rendering.
 */
export function predictCombinedOverlapExcursionLu(input: {
  outgoingSeries: ProfileSeries;
  incomingSeries: ProfileSeries;
  outgoingOverlapStartMs: number;
  outgoingOverlapEndMs: number;
  incomingOverlapStartMs: number;
  incomingOverlapEndMs: number;
  barCount: number;
  outgoingSoloLufs: number | null;
  incomingSoloLufs: number | null;
  outgoingGainDb: number;
  incomingGainDb: number;
  /** Fraction of the overlap at which bass switches from outgoing to incoming (default 0.75). */
  lowHandoverFrac?: number;
}): number | null {
  if (
    !input.outgoingSeries ||
    !input.incomingSeries ||
    input.outgoingSoloLufs == null ||
    input.incomingSoloLufs == null ||
    input.barCount < 1
  ) {
    return null;
  }
  const outSpan = input.outgoingOverlapEndMs - input.outgoingOverlapStartMs;
  const inSpan = input.incomingOverlapEndMs - input.incomingOverlapStartMs;
  if (outSpan <= 0 || inSpan <= 0) {
    return null;
  }
  const lowHandoverFrac =
    input.lowHandoverFrac != null && Number.isFinite(input.lowHandoverFrac)
      ? Math.max(0.1, Math.min(1, input.lowHandoverFrac))
      : 0.75;
  const outSolo = input.outgoingSoloLufs + input.outgoingGainDb;
  const inSolo = input.incomingSoloLufs + input.incomingGainDb;
  const envLow = Math.min(outSolo, inSolo);
  const envHigh = Math.max(outSolo, inSolo);
  const outBarMs = outSpan / input.barCount;
  const inBarMs = inSpan / input.barCount;
  let worst = 0;
  let measuredBars = 0;
  for (let bar = 0; bar < input.barCount; bar += 1) {
    const outRead = windowShortTermLoudness(input.outgoingSeries, {
      startMs: input.outgoingOverlapStartMs + bar * outBarMs,
      endMs: input.outgoingOverlapStartMs + (bar + 1) * outBarMs,
    });
    const inRead = windowShortTermLoudness(input.incomingSeries, {
      startMs: input.incomingOverlapStartMs + bar * inBarMs,
      endMs: input.incomingOverlapStartMs + (bar + 1) * inBarMs,
    });
    if (outRead?.medianLufs == null && inRead?.medianLufs == null) {
      continue;
    }
    measuredBars += 1;
    // Exact unity-sum two-band crossfade matching phrase_mix / bass_swap:
    // outgoing holds the low band until lowHandoverFrac, incoming takes it
    // from lowHandoverFrac onward, while mids/highs crossfade cos^2 + sin^2.
    const t = (bar + 0.5) / input.barCount;
    const outHigh = Math.cos((Math.PI / 2) * t) ** 2;
    const inHigh = Math.sin((Math.PI / 2) * t) ** 2;
    const wOut =
      t < lowHandoverFrac
        ? LOW_BAND_POWER_SHARE + HIGH_BAND_POWER_SHARE * outHigh
        : HIGH_BAND_POWER_SHARE * outHigh;
    const wIn =
      t < lowHandoverFrac
        ? HIGH_BAND_POWER_SHARE * inHigh
        : LOW_BAND_POWER_SHARE + HIGH_BAND_POWER_SHARE * inHigh;
    const pOut =
      outRead?.medianLufs != null
        ? wOut * Math.pow(10, (outRead.medianLufs + input.outgoingGainDb) / 10)
        : 0;
    const pIn =
      inRead?.medianLufs != null
        ? wIn * Math.pow(10, (inRead.medianLufs + input.incomingGainDb) / 10)
        : 0;
    const totalPower = pOut + pIn;
    if (totalPower <= 0) continue;
    const combinedLufs = 10 * Math.log10(totalPower);
    if (combinedLufs < envLow - COMBINED_OVERLAP_EXCURSION_LU) {
      const hole = combinedLufs - envLow;
      if (Math.abs(hole) > Math.abs(worst)) worst = hole;
    } else if (combinedLufs > envHigh + COMBINED_OVERLAP_EXCURSION_LU) {
      const swell = combinedLufs - envHigh;
      if (Math.abs(swell) > Math.abs(worst)) worst = swell;
    }
  }
  return measuredBars === 0 ? null : Number(worst.toFixed(2));
}

/** Shared final-window check for strict selection and repair. The pair search
 * used provisional gains and may have preceded a window shift. */
export function placedOverlapExcursionLu(
  transition: NonNullable<SetPlanEntry["transitionToNext"]>,
  barMs: number,
  profile: JoinLoudnessProfile,
  outgoingSeries: ProfileSeries,
  incomingSeries: ProfileSeries,
  outgoingGainDb: number,
  incomingGainDb: number,
) {
  const {
    barCount: bars,
    phraseShape,
    lowHandoverBar,
    mixInMs,
    incomingDropMs,
  } = transition.parameters;
  const barCount =
    typeof bars === "number" && bars >= 1
      ? Math.round(bars)
      : Math.max(1, Math.round(transition.durationMs / barMs));
  const lowHandoverFrac = effectiveLowHandoverFrac({
    barCount,
    barMs,
    transitionType: transition.type,
    phraseShape:
      phraseShape === "complementary" || phraseShape === "sequential" || phraseShape === "landing"
        ? phraseShape
        : null,
    lowHandoverBar: typeof lowHandoverBar === "number" ? lowHandoverBar : null,
    mixInMs: typeof mixInMs === "number" ? mixInMs : null,
    incomingDropMs: typeof incomingDropMs === "number" ? incomingDropMs : null,
  });
  const { outgoingOverlap, incomingOverlap, outgoingSolo, incomingSolo } = profile.regions;
  return predictCombinedOverlapExcursionLu({
    outgoingSeries,
    incomingSeries,
    barCount,
    outgoingGainDb,
    incomingGainDb,
    lowHandoverFrac,
    outgoingOverlapStartMs: outgoingOverlap.region.startMs,
    outgoingOverlapEndMs: outgoingOverlap.region.endMs,
    incomingOverlapStartMs: incomingOverlap.region.startMs,
    incomingOverlapEndMs: incomingOverlap.region.endMs,
    outgoingSoloLufs: outgoingSolo.medianLufs,
    incomingSoloLufs: incomingSolo.medianLufs,
  });
}

function memoKey(
  outgoingId: string,
  incomingId: string,
  options: {
    targetBpm: number;
    outgoingRate: number;
    incomingRate: number;
    maxBars?: PhraseBarCount;
    outgoingSourceStartMs?: number;
    outgoingHeadEndMs?: number;
    seed?: number | null;
    excludeKeys?: ReadonlySet<string>;
    hasSeries: boolean;
  },
): string {
  const excluded = options.excludeKeys ? [...options.excludeKeys].sort().join(",") : "";
  return [
    outgoingId,
    incomingId,
    options.targetBpm.toFixed(3),
    options.outgoingRate.toFixed(6),
    options.incomingRate.toFixed(6),
    options.maxBars ?? 32,
    Math.round(options.outgoingSourceStartMs ?? -1),
    Math.round(options.outgoingHeadEndMs ?? -1),
    options.seed ?? "none",
    options.hasSeries ? "s1" : "s0",
    excluded,
  ].join("|");
}

/**
 * W2.3: bounded joint candidate join search for one adjacent pair A -> B.
 * Evaluates 32/16/8-bar windows × outgoing exits at actual placed rates and
 * alignment against residual, groove, continuity, pair loudness feasibility,
 * and combined overlap excursion — keeping hard gates separate from soft
 * preference ranking, with seeded near-best selection and per-run memoization.
 */
export function selectBestJoinCandidate(
  outgoing: JoinCandidateTrack,
  incoming: JoinCandidateTrack,
  options: {
    dropAnchored?: boolean;
    targetBpm: number;
    outgoingRate: number;
    incomingRate: number;
    maxBars?: PhraseBarCount;
    outgoingSourceStartMs?: number;
    outgoingHeadEndMs?: number;
    outgoingSeries?: ProfileSeries;
    incomingSeries?: ProfileSeries;
    seed?: number | null;
    excludeKeys?: ReadonlySet<string>;
    memo?: JoinCandidateMemo;
  },
): JoinCandidateSelection {
  const hasSeries = Boolean(options.outgoingSeries && options.incomingSeries);
  const key = memoKey(outgoing.id, incoming.id, { ...options, hasSeries });
  const cached = options.memo?.get(key);
  if (cached) {
    return cached;
  }

  const allRaw = enumeratePhraseWindowCandidates(outgoing, incoming, {
    dropAnchored: options.dropAnchored,
    targetBpm: options.targetBpm,
    outgoingRate: options.outgoingRate,
    incomingRate: options.incomingRate,
    maxBars: options.maxBars,
    outgoingSourceStartMs: options.outgoingSourceStartMs,
    outgoingHeadEndMs: options.outgoingHeadEndMs,
  }).filter((item) => !options.excludeKeys?.has(item.key));

  // If drop-anchored enumeration yields nothing (e.g. non-drop-anchored track
  // or no detected drops), fall back to standard planPhraseWindow.
  if (allRaw.length === 0) {
    const fallback = planPhraseWindow(outgoing, incoming, {
      dropAnchored: options.dropAnchored,
      targetBpm: options.targetBpm,
      outgoingRate: options.outgoingRate,
      incomingRate: options.incomingRate,
      maxBars: options.maxBars,
      outgoingSourceStartMs: options.outgoingSourceStartMs,
      outgoingHeadEndMs: options.outgoingHeadEndMs,
    });
    const out: JoinCandidateSelection = {
      window: fallback,
      diagnostics: {
        evaluated: 1,
        baked: 1,
        rejectedByReason: {},
        nearBest: 1,
        chosenKey: null,
        predictedResidualMs: null,
        combinedOverlapExcursionLu: null,
        pairLoudnessFeasible: null,
      },
      allHardGatesPassed: true,
    };
    options.memo?.set(key, out);
    return out;
  }

  const drummed = allRaw.filter((item) => item.incomingHeadEnergy >= DRUMMED_HEAD_FLOOR);
  const pool = (drummed.length > 0 ? drummed : allRaw).slice(0, PLANNER_JOIN_MAX_CANDIDATES);

  const rejectedByReason: Partial<Record<JoinCandidateRejectionReason, number>> = {};
  const reject = (reason: JoinCandidateRejectionReason) => {
    rejectedByReason[reason] = (rejectedByReason[reason] ?? 0) + 1;
  };

  type Evaluated = {
    key: string;
    window: PhraseWindow;
    score: number;
    hardFailed: boolean;
    excursionFailed: boolean;
    predictedResidualMs: number | null;
    combinedOverlapExcursionLu: number | null;
    pairLoudnessFeasible: boolean | null;
  };

  const evaluated: Evaluated[] = [];
  let bakedCount = 0;
  const outAudioEnd = outgoing.analysis?.audioEndMs ?? outgoing.durationMs;
  const inAudioEnd = incoming.analysis?.audioEndMs ?? incoming.durationMs;
  const outBeats = outgoing.analysis?.beatTimesMs ?? [];
  const inBeats = incoming.analysis?.beatTimesMs ?? [];
  const barMs = options.targetBpm > 0 ? (4 * 60_000) / options.targetBpm : (4 * 60_000) / 174;

  for (const item of pool) {
    if (bakedCount >= PLANNER_JOIN_MAX_BAKES) break;
    bakedCount += 1;
    const baked = bakeWindowAlignment(outgoing, incoming, item.window, {
      targetBpm: options.targetBpm,
      outgoingRate: options.outgoingRate,
      incomingRate: options.incomingRate,
    });
    const overlapMs = Math.round(phraseDurationMs(baked.barCount, options.targetBpm));
    const outOverlapSrc = outputToSourceMs(overlapMs, options.outgoingRate);
    const inOverlapSrc = outputToSourceMs(overlapMs, options.incomingRate);
    const outStart = options.outgoingSourceStartMs ?? outgoing.analysis?.audioStartMs ?? 0;
    const outEnd = Math.min(Math.round(baked.mixOutMs + outOverlapSrc), outAudioEnd);
    const inStart = baked.mixInMs;
    const inEnd = inAudioEnd;

    let hardFailed = false;
    let excursionFailed = false;
    if (outEnd - outStart <= outOverlapSrc + 1_000 || inEnd - inStart <= inOverlapSrc + 1_000) {
      reject("OUT_OF_BOUNDS");
      hardFailed = true;
    }

    const residual = predictJoinResidualMs({
      outgoingBeatsMs: outBeats,
      incomingBeatsMs: inBeats,
      outgoingSourceStartMs: outStart,
      outgoingSourceEndMs: outEnd,
      incomingSourceStartMs: inStart,
      incomingSourceEndMs: inEnd,
      overlapMs,
      outgoingRate: options.outgoingRate,
      incomingRate: options.incomingRate,
      downbeatOffsetMs: baked.alignmentOffsetMs,
      alignmentPeriodMs: baked.alignmentPeriodMs,
      onsetLockBeats: baked.onsetLockBeats,
    });
    if (
      residual.residualMs != null &&
      Math.abs(residual.residualMs) > RENDER_CHECK_RESIDUAL_FAIL_MS
    ) {
      reject("PREDICTED_RESIDUAL");
      hardFailed = true;
    }

    const groove = structuralGrooveConflict(
      {
        syncopation: outgoing.analysis?.descriptors?.bars?.syncopation ?? undefined,
        bpm: outgoing.analysis?.bpm,
        downbeat0Ms: outgoing.analysis?.downbeatTimesMs?.[0] ?? null,
        windowStartMs: baked.mixOutMs,
        windowBars: baked.barCount,
      },
      {
        syncopation: incoming.analysis?.descriptors?.bars?.syncopation ?? undefined,
        bpm: incoming.analysis?.bpm,
        downbeat0Ms: incoming.analysis?.downbeatTimesMs?.[0] ?? null,
        windowStartMs: baked.mixInMs,
        windowBars: baked.barCount,
      },
      PLANNER_GROOVE_STRUCTURAL_CONFLICT_GAP,
    );
    if (groove.conflict && groove.gap != null) {
      reject("GROOVE_CONFLICT");
      hardFailed = true;
    }

    if (
      baked.continuity &&
      isEnergyDeathContinuity({
        valleyBars: baked.continuity.valleyBars,
        coexistenceBars: baked.continuity.coexistenceBars,
      })
    ) {
      reject("ENERGY_DEATH");
      hardFailed = true;
    }

    let loudnessFeasible: boolean | null = null;
    let combinedExcursion: number | null = null;
    let loudnessBonus = 0;
    if (hasSeries) {
      const profile = buildJoinLoudnessProfile({
        outgoingTrackId: outgoing.id,
        incomingTrackId: incoming.id,
        outgoing: {
          sourceStartMs: outStart,
          sourceEndMs: outEnd,
          playbackRate: options.outgoingRate,
        },
        incoming: {
          sourceStartMs: inStart,
          sourceEndMs: inEnd,
          playbackRate: options.incomingRate,
        },
        overlapMs,
        barMs,
        outgoingGainDb: 0,
        incomingGainDb: 0,
        outgoingSeries: options.outgoingSeries ?? null,
        incomingSeries: options.incomingSeries ?? null,
      });
      const pairCheck = pairLoudnessFeasible({
        outgoingSoloLufs: profile.regions.outgoingSolo.medianLufs,
        incomingSoloLufs: profile.regions.incomingSolo.medianLufs,
        outgoingTruePeakDb: outgoing.analysis?.truePeakDb ?? null,
        incomingTruePeakDb: incoming.analysis?.truePeakDb ?? null,
      });
      if (pairCheck) {
        loudnessFeasible = pairCheck.feasible;
        if (!pairCheck.feasible) {
          reject("LOUDNESS_INFEASIBLE");
          hardFailed = true;
        } else {
          // Prefer smaller residual step and less extreme gain adjustments.
          loudnessBonus += Math.max(0, 0.5 - Math.abs(pairCheck.bestStepLu) * 0.2);
          const lowHandoverFrac = effectiveLowHandoverFrac({
            barCount: baked.barCount,
            phraseShape: baked.phraseShape,
            exitKind: baked.exitKind,
            mixInMs: baked.mixInMs,
            incomingDropMs: baked.incomingDropMs,
            barMs,
          });
          combinedExcursion = predictCombinedOverlapExcursionLu({
            outgoingSeries: options.outgoingSeries ?? null,
            incomingSeries: options.incomingSeries ?? null,
            outgoingOverlapStartMs: Math.max(outStart, outEnd - outOverlapSrc),
            outgoingOverlapEndMs: outEnd,
            incomingOverlapStartMs: inStart,
            incomingOverlapEndMs: Math.min(inEnd, inStart + inOverlapSrc),
            barCount: baked.barCount,
            outgoingSoloLufs: profile.regions.outgoingSolo.medianLufs,
            incomingSoloLufs: profile.regions.incomingSolo.medianLufs,
            outgoingGainDb: pairCheck.suggestedOutGainDb,
            incomingGainDb: pairCheck.suggestedInGainDb,
            lowHandoverFrac,
          });
          if (
            combinedExcursion != null &&
            Math.abs(combinedExcursion) > COMBINED_OVERLAP_EXCURSION_LU
          ) {
            reject("OVERLAP_EXCURSION");
            excursionFailed = true;
          } else if (combinedExcursion === 0) {
            loudnessBonus += 1.5;
          }
        }
      }
    }

    // W2.2 (Decision D2): apply local timing confidence as a ranking signal
    // until calibrated against the 98 owner-accepted joins. `disagree` on
    // either overlap side incurs a strong penalty; `insufficient` abstains
    // with a mild lower rank.
    const localTiming = pairLocalTimingConfidence(
      localTimingConfidence(
        outgoing.analysis?.descriptors?.gridPhaseIntervals,
        Math.max(outStart, outEnd - outOverlapSrc),
        outEnd,
      ),
      localTimingConfidence(
        incoming.analysis?.descriptors?.gridPhaseIntervals,
        inStart,
        Math.min(inEnd, inStart + inOverlapSrc),
      ),
    );
    const localTimingAdj =
      localTiming.state === "disagree" ? -1.5 : localTiming.state === "agree" ? 0.25 : 0;
    const residualBonus =
      residual.residualMs === 0
        ? 0.5
        : residual.residualMs != null
          ? Math.max(0, 0.4 - Math.abs(residual.residualMs) / 100)
          : 0;
    const barBonus = baked.barCount === 32 ? 0.15 : baked.barCount === 16 ? 0.1 : -0.5;
    const score = item.baseScore + residualBonus + loudnessBonus + localTimingAdj + barBonus;

    evaluated.push({
      key: item.key,
      window: baked,
      score,
      hardFailed,
      excursionFailed,
      predictedResidualMs: residual.residualMs,
      combinedOverlapExcursionLu: combinedExcursion,
      pairLoudnessFeasible: loudnessFeasible,
    });
  }

  // Tiered selection:
  // 1. Candidates passing ALL hard gates AND zero overlap excursion.
  // 2. Candidates passing all non-excursion hard gates (smallest excursion first).
  // 3. Fallback to best evaluated candidate (downstream selection gate will reject).
  const tier1 = evaluated.filter((c) => !c.hardFailed && !c.excursionFailed);
  const tier2 = evaluated.filter((c) => !c.hardFailed);
  const tierSurvivors = tier1.length > 0 ? tier1 : tier2.length > 0 ? tier2 : evaluated;
  // Mirror pickHandoffCandidate: prefer 16/32-bar blends over 8-bar within the
  // same feasibility tier; 8-bar only wins when longer overlaps fail a gate.
  const longSurvivors = tierSurvivors.filter((c) => c.window.barCount >= 16);
  const preferred = longSurvivors.length > 0 ? longSurvivors : tierSurvivors;
  // In tier 2, keep the musical ranking and seeded draw inside one fixed
  // excursion band. Pairwise epsilon comparisons are not transitive.
  const excursion = (c: Evaluated) => Math.abs(c.combinedOverlapExcursionLu ?? 0);
  const maxExcursion =
    tier1.length === 0 && tier2.length > 0
      ? Math.min(...preferred.map(excursion)) + 0.25
      : Infinity;
  const survivors = preferred.filter((c) => excursion(c) <= maxExcursion);
  survivors.sort((a, b) => {
    return b.score - a.score || b.window.mixOutMs - a.window.mixOutMs || a.key.localeCompare(b.key);
  });

  const bestScore = survivors[0]!.score;
  const nearBest = survivors.filter((c) => bestScore - c.score <= PLANNER_JOIN_NEAR_BEST_MARGIN);
  let picked = nearBest[0]!;
  if (nearBest.length > 1 && options.seed != null) {
    const h = hashSeed(options.seed, `${outgoing.id}->${incoming.id}:join`);
    const idx = Math.floor(h * nearBest.length) % nearBest.length;
    picked = nearBest[idx]!;
  }

  const out: JoinCandidateSelection = {
    window: picked.window,
    diagnostics: {
      evaluated: pool.length,
      baked: bakedCount,
      rejectedByReason,
      nearBest: nearBest.length,
      chosenKey: picked.key,
      predictedResidualMs: picked.predictedResidualMs,
      combinedOverlapExcursionLu: picked.combinedOverlapExcursionLu,
      pairLoudnessFeasible: picked.pairLoudnessFeasible,
    },
    allHardGatesPassed: tier1.length > 0,
  };
  options.memo?.set(key, out);
  return out;
}
