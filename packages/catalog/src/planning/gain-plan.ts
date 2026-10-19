import {
  DomainError,
  LEVEL_MATCH_GAIN_POLICY_VERSION,
  solveSequenceGains,
  type SequenceGainEntry,
  type SequenceGainJoin,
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
    bodyLufs: bodyLufsByTrack.get(entry.trackId) ?? null,
    truePeakDb: entry.truePeakDb,
    pinnedGainDb: entry.gainSource === "pinned" ? entry.gainDb : null,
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
