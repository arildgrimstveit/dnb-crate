import {
  pairKey,
  recordingFamilyKeyFrom,
  VARIETY_RECENT_ARTIST_COST,
  VARIETY_REPEATED_OPENER_COST,
  VARIETY_REPEATED_PAIR_COST,
  VARIETY_REPEATED_TRACK_COST,
  type PlanExplanation,
  type ScoreBreakdown,
  type Track,
} from "@dnb-crate/domain";
import { primaryArtistKey } from "./shared.ts";

type Variety = NonNullable<PlanExplanation["variety"]>;
export type VarietyHistory = Pick<
  Variety,
  "trackIds" | "pairs" | "openerTrackIds" | "recentArtistUses"
> & {
  mode?: Variety["historyMode"];
};

/** Keep recording identity (duplicate files) and musical family (edits/remixes)
 * distinct, but charge a repeat only once. Pair order matters. */
export function varietyScorer(
  catalog: Track[],
  history: VarietyHistory | undefined,
  strength: number,
) {
  const families = new Map(catalog.map((t) => [t.id, recordingFamilyKeyFrom(t)]));
  const recordings = new Map(catalog.map((t) => [t.id, t.recordingKey ?? t.id]));
  const family = (id: string) => families.get(id) ?? id;
  const recording = (id: string) => recordings.get(id) ?? id;
  const index = (ids: string[]) => new Set(ids.flatMap((id) => [family(id), recording(id)]));
  const tracks = index(history?.trackIds ?? []);
  const openers = index(history?.openerTrackIds ?? []);
  const keys = (a: string, b: string) => [
    pairKey(family(a), family(b)),
    pairKey(recording(a), recording(b)),
  ];
  const pairs = new Set(history?.pairs.flatMap((p) => keys(p.outgoingTrackId, p.incomingTrackId)));
  const repeats = (ids: Set<string>, id: string) => ids.has(family(id)) || ids.has(recording(id));
  const repeatedPair = (a: string, b: string) => keys(a, b).some((key) => pairs.has(key));

  function apply(score: ScoreBreakdown, source: Track | null, candidate: Track) {
    const track = repeats(tracks, candidate.id);
    const pair = source && repeatedPair(source.id, candidate.id);
    const opener = !source && repeats(openers, candidate.id);
    const artist = history?.recentArtistUses?.[primaryArtistKey(candidate) ?? ""] ?? 0;
    const cost =
      strength *
      ((track ? VARIETY_REPEATED_TRACK_COST : 0) +
        (pair ? VARIETY_REPEATED_PAIR_COST : 0) +
        (opener ? VARIETY_REPEATED_OPENER_COST : 0) +
        artist * VARIETY_RECENT_ARTIST_COST);
    score.components.recentlyUsed -= cost;
    score.total -= cost;
    if (track) score.reasons.push("RECENT_MIX_RECORDING");
    if (pair) score.reasons.push("RECENT_MIX_PAIR");
    if (opener) score.reasons.push("RECENT_MIX_OPENER");
    if (artist) score.reasons.push(`RECENT_MIX_ARTIST(${artist})`);
  }

  function explain(referencePlanIds: string[], selected: Track[]): Variety {
    return {
      referencePlanIds,
      strength,
      historyMode: history?.mode ?? "explicit",
      policyVersion: 2,
      recentArtistUses: history?.recentArtistUses ?? {},
      openerTrackIds: history?.openerTrackIds ?? [],
      trackIds: history?.trackIds ?? [],
      pairs: history?.pairs ?? [],
      repeatedTracks: selected.filter((t) => repeats(tracks, t.id)).length,
      repeatedPairs: selected.slice(1).filter((t, i) => repeatedPair(selected[i]!.id, t.id)).length,
    };
  }
  return { apply, explain, family };
}
