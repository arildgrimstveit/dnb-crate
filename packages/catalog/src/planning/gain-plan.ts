import {
  DomainError,
  LEVEL_MATCH_GAIN_POLICY_VERSION,
  solveSequenceGains,
  type SequenceGainEntry,
  type SequenceGainJoin,
  type SetPlanEntry,
  type TimeIndexedLoudness,
} from "@dnb-crate/domain";

import {
  buildJoinLoudnessProfile,
  type JoinLoudnessProfile,
  type ProfileDeck,
  type ProfileSeries,
} from "./loudness-profile.ts";

/**
 * L04 (19 October loudness investigation): orchestrate the sequence
 * constraint solver over a plan's connected sequence. The incident's
 * second root cause: independent per-deck caps defeated matching — the
 * planner chose one set median, clamped every track independently, and
 * when a quiet track could not reach the reference the louder neighbor
 * never came down to meet it. planSequenceGains derives each join's
 * UNGAINED LOCAL DIFFERENCE from the same placed regions the renderer
 * plays (L03), intersects every entry's gain interval with the shared
 * peak ceiling and explicit pins (L01), and solves the whole chain at
 * once — a middle entry's gain participates in BOTH neighboring joins.
 */

export type GainPlanEntry = {
  entryId: string;
  trackId: string;
  gainDb: number;
  gainSource?: "pinned" | "derived";
  /** Whole-source true peak for the headroom bound (null = unknown). */
  truePeakDb: number | null;
  /** L04 planner integration: the level-match anchor input the entry's
   * current gain was derived from (body value with integrated
   * fallback). Unknown anchors keep the current gain. */
  anchorLufs?: number | null;
};

export type GainPlanJoin = {
  outgoing: ProfileDeck & { trackId: string };
  incoming: ProfileDeck & { trackId: string };
  overlapMs: number;
  incomingNextOverlapMs?: number | null;
  barMs?: number | null;
};

export type GainPlanResult = {
  status: "solved" | "unsatisfiable";
  policyVersion: number;
  /** Per-entry resolved gains (the one value entry/contract/frozen
   * request/manifest all carry — L01). */
  gains: Array<{ entryId: string; gainDb: number; atBound: string }>;
  /** Per-join predicted local steps under the resolved gains. */
  joins: Array<{
    index: number;
    ungainedDifferenceLu: number | null;
    predictedStepLu: number | null;
    withinBudget: boolean | null;
    profileSufficientEvidence: boolean;
  }>;
  /** The L03 profiles the solver's local differences came from. */
  profiles: JoinLoudnessProfile[];
  blocking: ReturnType<typeof solveSequenceGains>["blocking"];
  unknownJoins: number[];
};

export function planSequenceGains(input: {
  entries: GainPlanEntry[];
  joins: GainPlanJoin[];
  seriesByTrackId: Map<string, ProfileSeries>;
  budgetLu?: number;
}): GainPlanResult {
  const { entries, joins } = input;
  if (entries.length === 0) {
    return {
      status: "solved",
      policyVersion: LEVEL_MATCH_GAIN_POLICY_VERSION,
      gains: [],
      joins: [],
      profiles: [],
      blocking: null,
      unknownJoins: [],
    };
  }
  if (joins.length !== Math.max(0, entries.length - 1)) {
    throw new DomainError(
      "INVALID_SET_PLAN",
      `planSequenceGains expects one join per adjacent entry pair: ${entries.length} entries, ${joins.length} joins`,
    );
  }

  // L03 profiles provide the join-local levels (body level anchors come
  // from the stored whole-series medians — the L02 row summaries).
  const profiles: JoinLoudnessProfile[] = [];
  const bodyLufsByTrack = new Map<string, number | null>();
  for (const entry of entries) {
    const series = input.seriesByTrackId.get(entry.trackId) ?? null;
    bodyLufsByTrack.set(entry.trackId, series?.medianShortTermLufs ?? null);
  }
  const solverJoins: SequenceGainJoin[] = joins.map((join, index) => {
    const profile = buildJoinLoudnessProfile({
      outgoingTrackId: join.outgoing.trackId,
      incomingTrackId: join.incoming.trackId,
      outgoing: join.outgoing,
      incoming: join.incoming,
      overlapMs: join.overlapMs,
      incomingNextOverlapMs: join.incomingNextOverlapMs ?? null,
      barMs: join.barMs ?? null,
      outgoingGainDb: 0,
      incomingGainDb: 0,
      outgoingSeries: input.seriesByTrackId.get(join.outgoing.trackId) ?? null,
      incomingSeries: input.seriesByTrackId.get(join.incoming.trackId) ?? null,
    });
    profiles.push(profile);
    // The ungained difference is read from the zero-gain profile's
    // endpoint regions: incoming solo minus outgoing solo. Missing
    // evidence stays unknown — the constraint is not asserted.
    const d =
      profile.regions.incomingSolo.medianLufs != null &&
      profile.regions.outgoingSolo.medianLufs != null
        ? Number(
            (
              profile.regions.incomingSolo.medianLufs - profile.regions.outgoingSolo.medianLufs
            ).toFixed(2),
          )
        : null;
    void index;
    return { ungainedDifferenceLu: d };
  });

  const solverEntries: SequenceGainEntry[] = entries.map((entry) => ({
    id: entry.entryId,
    // L04 planner integration: the explicit level-match anchor wins;
    // the stored series median is the fallback; unknown keeps the
    // current gain through currentGainDb.
    bodyLufs: entry.anchorLufs ?? bodyLufsByTrack.get(entry.trackId) ?? null,
    truePeakDb: entry.truePeakDb,
    pinnedGainDb: entry.gainSource === "pinned" ? entry.gainDb : null,
    currentGainDb: entry.gainDb,
  }));
  const solved = solveSequenceGains(solverEntries, solverJoins, {
    budgetLu: input.budgetLu,
  });
  return {
    status: solved.status,
    policyVersion: solved.policyVersion,
    gains:
      solved.status === "solved"
        ? solved.gains.map((gain) => ({
            entryId: gain.id,
            gainDb: gain.gainDb,
            atBound: gain.atBound,
          }))
        : [],
    joins: solved.joins.map((join) => ({
      index: join.index,
      ungainedDifferenceLu: join.ungainedDifferenceLu,
      predictedStepLu: join.predictedStepLu,
      withinBudget: join.withinBudget,
      profileSufficientEvidence: profiles[join.index]?.sufficientEvidence ?? false,
    })),
    profiles,
    blocking: solved.blocking,
    unknownJoins: solved.unknownJoins,
  };
}

/** Series lookup helper for callers holding stored rows. */
export function seriesMapFor(
  rows: Array<{
    trackId: string;
    series: (TimeIndexedLoudness & { contentHash?: string | null }) | null;
  }>,
): Map<string, ProfileSeries> {
  return new Map(rows.map((row) => [row.trackId, row.series]));
}

const JOIN_CONTRACT_KEYS = ["resolvedJoin", "joinResolution"] as const;

/**
 * L04 planner integration: run the sequence solver over a built plan's
 * entries (after candidate placement and after edits) and return entries
 * whose DERIVED gains were adjusted to meet the per-join budgets. Pins
 * survive verbatim; unknown anchors keep their current gains (the solver
 * never invents a gain for unknown material); an unsatisfiable chain
 * returns the entries UNCHANGED with its blocking reason (the plan keeps
 * the level-match gains and the L06 repair / review path handles it —
 * planning does not silently drop tracks here).
 *
 * A gain change invalidates the stamped resolved-join contract of that
 * entry's outgoing transition (the contract records the OLD gain; L01
 * keeps one resolved value everywhere — the renderer re-resolves).
 */
export function applySequenceGainsToEntries(
  entries: ReadonlyArray<SetPlanEntry>,
  context: {
    anchorByTrackId: Map<string, { lufs: number | null; truePeakDb: number | null }>;
    seriesByTrackId: Map<string, ProfileSeries>;
    barMs: number | null;
  },
): { entries: SetPlanEntry[]; result: GainPlanResult } {
  const list = [...entries];
  if (list.length < 2) {
    return {
      entries: list,
      result: {
        status: "solved",
        policyVersion: LEVEL_MATCH_GAIN_POLICY_VERSION,
        gains: [],
        joins: [],
        profiles: [],
        blocking: null,
        unknownJoins: [],
      },
    };
  }
  const joins: GainPlanJoin[] = list.slice(0, -1).map((outgoing, index) => {
    const incoming = list[index + 1]!;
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
      barMs: context.barMs,
    };
  });
  const result = planSequenceGains({
    entries: list.map((entry) => ({
      entryId: entry.id,
      trackId: entry.trackId,
      gainDb: entry.gainDb,
      gainSource: entry.gainSource,
      truePeakDb: context.anchorByTrackId.get(entry.trackId)?.truePeakDb ?? null,
      anchorLufs: context.anchorByTrackId.get(entry.trackId)?.lufs ?? null,
    })),
    joins,
    seriesByTrackId: context.seriesByTrackId,
  });
  if (result.status !== "solved") {
    return { entries: list, result };
  }
  const gainByEntryId = new Map(result.gains.map((gain) => [gain.entryId, gain.gainDb]));
  const adjusted = list.map((entry) => {
    const solvedGain = gainByEntryId.get(entry.id);
    if (solvedGain == null || solvedGain === entry.gainDb || entry.gainSource === "pinned") {
      return entry;
    }
    // The stamped join contract on this entry's outgoing transition
    // records the old gain — strip it so one resolved value survives.
    const transition = entry.transitionToNext;
    const parameters = transition?.parameters as Record<string, unknown> | undefined;
    let nextTransition = transition;
    if (
      transition &&
      parameters &&
      ("resolvedJoin" in parameters || "joinResolution" in parameters)
    ) {
      const rest: Record<string, unknown> = { ...parameters };
      let touched = false;
      for (const key of JOIN_CONTRACT_KEYS) {
        if (key in rest) {
          delete rest[key];
          touched = true;
        }
      }
      if (touched) {
        rest.gainInvalidated = "sequence-solver";
      }
      nextTransition = { ...transition, parameters: rest as typeof transition.parameters };
    }
    return {
      ...entry,
      gainDb: solvedGain,
      gainSource: "derived" as const,
      gainTrackId: entry.trackId,
      gainPolicy: LEVEL_MATCH_GAIN_POLICY_VERSION,
      ...(nextTransition !== transition ? { transitionToNext: nextTransition } : {}),
    };
  });
  return { entries: adjusted, result };
}
