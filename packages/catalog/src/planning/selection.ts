import {
  DEFAULT_TRANSITION_OVERLAP_MS,
  MIN_PLAYABLE_DURATION_MS,
  RENDER_CHECK_RESIDUAL_FAIL_MS,
  harmonicRelation,
  isConservativeHarmonic,
  resolveCanonicalKeyConfidence,
  type SelectionScoreBuckets,
  type SetPlanEntry,
  type Track,
} from "@dnb-crate/domain";

import { verifiesAppliedRecipe } from "./applied-recipe.ts";
import { planSequenceGains } from "./gain-plan.ts";
import {
  COMBINED_OVERLAP_EXCURSION_LU,
  effectiveLowHandoverFrac,
  predictCombinedOverlapExcursionLu,
  type JoinCandidateMemo,
} from "./join-candidates.ts";
import { buildEntries, playableMs, type TimelineAnalysis } from "./timeline.ts";
import type { RecipeRecallLookup } from "./recall.ts";
import type { CompiledPlanningConstraints } from "./constraints.ts";
import { artistKey, isEnergyDeathContinuity } from "./shared.ts";
import type { ProfileSeries } from "./loudness-profile.ts";

export function hasShortPlayable(entries: SetPlanEntry[], tracks: Track[]): boolean {
  const durations = new Map(tracks.map((track) => [track.id, track.durationMs]));
  return entries.some((entry) => {
    const durationMs = durations.get(entry.trackId) ?? 0;
    return durationMs >= MIN_PLAYABLE_DURATION_MS && playableMs(entry) < MIN_PLAYABLE_DURATION_MS;
  });
}

export function typicalPlayable(tracks: Track[]): number {
  if (tracks.length === 0) {
    return 240_000;
  }
  const avg = tracks.reduce((sum, track) => sum + track.durationMs, 0) / tracks.length;
  return Math.max(avg - DEFAULT_TRANSITION_OVERLAP_MS, 60_000);
}

export function respectsSpacing(track: Track, recent: Track[], spacing: number): boolean {
  if (spacing <= 0) {
    return true;
  }
  const key = artistKey(track);
  if (key === null) {
    return true;
  }
  return !recent.slice(-spacing).some((item) => artistKey(item) === key);
}

export function playableFromAnalysis(track: Track, analysis?: TimelineAnalysis): number {
  if (
    analysis?.mixInMs != null &&
    analysis.mixOutMs != null &&
    analysis.mixOutMs > analysis.mixInMs
  ) {
    return analysis.mixOutMs - analysis.mixInMs;
  }
  return Math.max(track.durationMs - DEFAULT_TRANSITION_OVERLAP_MS, 0);
}

export function scoreBuckets(
  breakdown: {
    components: {
      mood: number;
      subgenre: number;
      joinLevel: number;
      joinStructure: number;
      joinAligned: number;
      structure: number;
      harmonic: number;
      joinHarmonic: number;
      joinMood: number;
      bpm: number;
      feedback: number;
    };
  },
  lookahead: number,
): SelectionScoreBuckets {
  const { components } = breakdown;
  return {
    moodFit: components.mood + components.subgenre,
    joinQuality:
      components.joinLevel +
      components.joinStructure +
      components.joinAligned +
      components.structure,
    keyCoverage: components.harmonic + components.joinHarmonic + components.joinMood,
    timeFit: components.bpm,
    lookahead,
    feedback: components.feedback,
  };
}

export type EntryRebuilder = {
  rebuildEntries: (tracks: Track[]) => SetPlanEntry[];
  /** Null when the timeline cannot host native bodies / valid rate regions. */
  rebuildEntriesOrNull: (tracks: Track[]) => SetPlanEntry[] | null;
};

export function makeEntryRebuilder(
  analyses: Map<string, TimelineAnalysis>,
  options: {
    dropAnchored?: boolean | undefined;
    targetBpm?: number | null;
    recall?: RecipeRecallLookup | null;
    /** L03: stored loudness series lookup for contract profile freezes. */
    loudnessSeries?: (trackId: string) => ProfileSeries | null;
    seed?: number | null;
    joinCandidateMemo?: JoinCandidateMemo;
  },
): EntryRebuilder {
  const rebuildEntries = (tracks: Track[]) =>
    buildEntries(
      tracks.map((track) => ({
        ...track,
        analysis: analyses.get(track.id) ?? null,
        fileFingerprint: track.fileFingerprint,
        title: track.title,
      })),
      undefined,
      undefined,
      {
        dropAnchored: options.dropAnchored,
        targetBpm: options.targetBpm,
        recall: options.recall,
        loudnessSeries: options.loudnessSeries,
        seed: options.seed,
        joinCandidateMemo: options.joinCandidateMemo,
      },
    );
  const rebuildEntriesOrNull = (tracks: Track[]): SetPlanEntry[] | null => {
    try {
      return rebuildEntries(tracks);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes("native body") || error.message.includes("Invalid rate-region"))
      ) {
        return null;
      }
      throw error;
    }
  };
  return { rebuildEntries, rebuildEntriesOrNull };
}

/** Strict-quality gate over a candidate sequence: recording duplicates,
 * timeline feasibility, artist spacing, pinned recipes, grid/key evidence,
 * crossfades, and conservative harmony. Returns the first failure or null. */
export function makeSelectionQualityCheck(input: {
  qualityPolicy: "strict" | "off";
  compiled: CompiledPlanningConstraints;
  recipeLookup: RecipeRecallLookup;
  analyses: Map<string, TimelineAnalysis>;
  spacing: number;
  rebuildEntriesOrNull: (tracks: Track[]) => SetPlanEntry[] | null;
  loudnessSeries?: (trackId: string) => ProfileSeries | null;
  targetBpm?: number | null;
}): (tracks: Track[]) => string | null {
  const {
    qualityPolicy,
    compiled,
    recipeLookup,
    analyses,
    spacing,
    rebuildEntriesOrNull,
    loudnessSeries,
    targetBpm,
  } = input;
  return (tracks: Track[]): string | null => {
    if (qualityPolicy === "off" || tracks.length < 2) {
      return null;
    }
    const recordings = tracks.flatMap((track) => (track.recordingKey ? [track.recordingKey] : []));
    if (new Set(recordings).size !== recordings.length) return "DUPLICATE_RECORDING";
    const entries = rebuildEntriesOrNull(tracks);
    if (!entries) {
      return "TIMELINE";
    }
    if (tracks.some((track, i) => !respectsSpacing(track, tracks.slice(0, i), spacing)))
      return "ARTIST_SPACING";
    for (let i = 0; i < entries.length - 1; i += 1) {
      const outgoing = tracks[i]!;
      const incoming = tracks[i + 1]!;
      const requirement = compiled.constraintFor(outgoing.id, incoming.id);
      const record = recipeLookup
        .listForPair(outgoing.id, incoming.id)
        .find((row) => row.id === entries[i]?.transitionToNext?.parameters.appliedRecipeId);
      const applied =
        record != null &&
        verifiesAppliedRecipe(record, entries[i]!, entries[i + 1]!, outgoing, incoming);
      if (
        requirement?.reuse === "recipe" &&
        requirement.strength === "required" &&
        (!applied || (requirement.recipeId && requirement.recipeId !== record?.id))
      )
        return "EXACT_RECIPE";
      if (requirement?.allowQualityException) {
        continue;
      }
      const transition = entries[i]?.transitionToNext;
      if (applied) {
        continue;
      }
      if (!analyses.get(outgoing.id)?.gridOk || !analyses.get(incoming.id)?.gridOk)
        return "GRID_EVIDENCE";
      if (
        [outgoing, incoming].some(
          (track) =>
            resolveCanonicalKeyConfidence(track, {
              musicalKey: track.musicalKey,
              keyConfidence: analyses.get(track.id)?.keyConfidence ?? null,
            }) < 0.5,
        )
      )
        return "KEY_CONFIDENCE";
      if (transition?.type === "crossfade") {
        return "CROSSFADE";
      }
      // W2.1: reject aligned joins whose placed stored-grid residual already
      // exceeds the render-check gate (>40 ms) before committing the track.
      if (
        (transition?.type === "phrase_mix" || transition?.type === "bass_swap") &&
        typeof transition.parameters.predictedResidualMs === "number" &&
        Math.abs(transition.parameters.predictedResidualMs) > RENDER_CHECK_RESIDUAL_FAIL_MS
      ) {
        return "PREDICTED_RESIDUAL";
      }
      // W2.3: reject joins that still carry a predicted combined overlap
      // excursion (> 3 LU hole/swell) even after candidate search tried all
      // 32/16/8-bar exits/entries.
      if (
        (transition?.type === "phrase_mix" || transition?.type === "bass_swap") &&
        typeof transition.parameters.combinedOverlapExcursionLu === "number" &&
        Math.abs(transition.parameters.combinedOverlapExcursionLu) > COMBINED_OVERLAP_EXCURSION_LU
      ) {
        return "OVERLAP_EXCURSION";
      }
      // Energy-death signature (2026-10 listening sessions): a chain whose
      // fade rides a dying outgoing tail while the drums never co-carry is
      // rejected before the track is ever selected.
      if (
        isEnergyDeathContinuity({
          valleyBars:
            typeof transition?.parameters.continuityValleyBars === "number"
              ? transition.parameters.continuityValleyBars
              : null,
          coexistenceBars:
            typeof transition?.parameters.continuityCoexistenceBars === "number"
              ? transition.parameters.continuityCoexistenceBars
              : null,
        })
      ) {
        return "ENERGY_CONTINUITY";
      }
      if (!isConservativeHarmonic(harmonicRelation(outgoing.camelotKey, incoming.camelotKey))) {
        return "HARMONY";
      }
    }
    // W2.3 + L04: verify the connected loudness chain is satisfiable within
    // [-6, +3] dB and true-peak ceilings before committing a track so the
    // planner never ships an unsatisfiable -6.7 LU handover.
    if (loudnessSeries != null && entries.length >= 2) {
      const seriesByTrackId = new Map<string, ProfileSeries>();
      let hasAnySeries = false;
      for (const entry of entries) {
        if (!seriesByTrackId.has(entry.trackId)) {
          const series = loudnessSeries(entry.trackId) ?? null;
          seriesByTrackId.set(entry.trackId, series);
          if (series != null) hasAnySeries = true;
        }
      }
      if (hasAnySeries) {
        const barMs = targetBpm != null && targetBpm > 0 ? (4 * 60_000) / targetBpm : null;
        const solved = planSequenceGains({
          entries: entries.map((entry) => {
            const a = analyses.get(entry.trackId);
            return {
              entryId: entry.id,
              trackId: entry.trackId,
              gainDb: entry.gainDb,
              gainSource: entry.gainSource,
              truePeakDb: a?.truePeakDb ?? null,
              anchorLufs: a?.bodyShortTermLufs ?? a?.integratedLufs ?? null,
            };
          }),
          joins: entries.slice(0, -1).map((outgoing, idx) => {
            const incoming = entries[idx + 1]!;
            return {
              outgoing: {
                trackId: outgoing.trackId,
                sourceStartMs: outgoing.sourceStartMs,
                sourceEndMs: outgoing.sourceEndMs,
                playbackRate: outgoing.playbackRate,
              },
              incoming: {
                trackId: incoming.trackId,
                sourceStartMs: incoming.sourceStartMs,
                sourceEndMs: incoming.sourceEndMs,
                playbackRate: incoming.playbackRate,
              },
              overlapMs: outgoing.transitionToNext?.durationMs ?? 0,
              incomingNextOverlapMs: incoming.transitionToNext?.durationMs ?? 0,
              barMs,
            };
          }),
          seriesByTrackId,
        });
        if (solved.status === "unsatisfiable") {
          return "LOUDNESS_CHAIN_INFEASIBLE";
        }
        // Re-check combined overlap excursion under the ACTUAL solved chain
        // gains (not just the isolated pair's suggested gains) so chain-level
        // gain shifts never expose a mid-overlap hole or swell > 3 LU.
        const solvedGainByEntryId = new Map(solved.gains.map((g) => [g.entryId, g.gainDb]));
        for (let i = 0; i + 1 < entries.length; i += 1) {
          const outgoing = entries[i]!;
          const incoming = entries[i + 1]!;
          const transition = outgoing.transitionToNext;
          if (
            !transition ||
            (transition.type !== "phrase_mix" && transition.type !== "bass_swap")
          ) {
            continue;
          }
          const req = compiled.constraintFor(outgoing.trackId, incoming.trackId);
          if (req?.allowQualityException) continue;
          const prof = solved.profiles[i];
          if (!prof) continue;
          const barCount =
            typeof transition.parameters.barCount === "number" &&
            transition.parameters.barCount >= 1
              ? Math.round(transition.parameters.barCount)
              : barMs != null && barMs > 0
                ? Math.max(1, Math.round(transition.durationMs / barMs))
                : 16;
          const lowHandoverFrac = effectiveLowHandoverFrac({
            barCount,
            phraseShape:
              transition.parameters.phraseShape === "complementary" ||
              transition.parameters.phraseShape === "sequential" ||
              transition.parameters.phraseShape === "landing"
                ? transition.parameters.phraseShape
                : null,
            lowHandoverBar:
              typeof transition.parameters.lowHandoverBar === "number"
                ? transition.parameters.lowHandoverBar
                : null,
            mixInMs:
              typeof transition.parameters.mixInMs === "number"
                ? transition.parameters.mixInMs
                : null,
            incomingDropMs:
              typeof transition.parameters.incomingDropMs === "number"
                ? transition.parameters.incomingDropMs
                : null,
            barMs,
            transitionType: transition.type,
          });
          const exc = predictCombinedOverlapExcursionLu({
            outgoingSeries: seriesByTrackId.get(outgoing.trackId) ?? null,
            incomingSeries: seriesByTrackId.get(incoming.trackId) ?? null,
            outgoingOverlapStartMs: prof.regions.outgoingOverlap.region.startMs,
            outgoingOverlapEndMs: prof.regions.outgoingOverlap.region.endMs,
            incomingOverlapStartMs: prof.regions.incomingOverlap.region.startMs,
            incomingOverlapEndMs: prof.regions.incomingOverlap.region.endMs,
            barCount,
            outgoingSoloLufs: prof.regions.outgoingSolo.medianLufs,
            incomingSoloLufs: prof.regions.incomingSolo.medianLufs,
            outgoingGainDb: solvedGainByEntryId.get(outgoing.id) ?? outgoing.gainDb,
            incomingGainDb: solvedGainByEntryId.get(incoming.id) ?? incoming.gainDb,
            lowHandoverFrac,
          });
          if (exc != null && Math.abs(exc) > COMBINED_OVERLAP_EXCURSION_LU) {
            return "OVERLAP_EXCURSION";
          }
        }
      }
    }
    return null;
  };
}
