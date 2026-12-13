import { createCatalogRuntime } from "../../packages/catalog/src/index.ts";
import { planDurationMs } from "../../packages/catalog/src/planning/timeline.ts";
import { camelotDistance, harmonicRelation, loadConfig } from "../../packages/domain/src/index.ts";

const planId = process.argv[2];
if (!planId) {
  throw new Error("usage: summarize-plan.mts <planId>");
}
const runtime = createCatalogRuntime(loadConfig(), undefined, { passive: true });
const stored = runtime.setPlans.findById(planId);
if (!stored) {
  await runtime.close();
  throw new Error(`Plan not found: ${planId}`);
}
const { plan, explanation } = stored;
const tracks = new Map(runtime.repository.listAll().map((track) => [track.id, track]));
const rows = plan.entries.map((entry, index) => {
  const track = tracks.get(entry.trackId);
  const next = plan.entries[index + 1];
  const nextTrack = next ? tracks.get(next.trackId) : null;
  const trans = entry.transitionToNext;
  const playable = entry.sourceEndMs - entry.sourceStartMs;
  return {
    i: index,
    artist: track?.artist,
    title: track?.title,
    key: track?.musicalKey,
    camelot: track?.camelotKey,
    keySource: track?.keySource,
    bpm: track?.bpm,
    playable,
    rate: Number(entry.playbackRate.toFixed(4)),
    type: trans?.type ?? null,
    bars: trans?.parameters.barCount ?? null,
    reason: trans?.parameters.reason ?? null,
    intent: trans?.parameters.intent ?? null,
    shape: trans?.parameters.phraseShape ?? null,
    keyClash: trans?.parameters.keyClash ?? false,
    relation: nextTrack ? harmonicRelation(track?.camelotKey ?? null, nextTrack.camelotKey) : null,
    camelotDist: nextTrack
      ? camelotDistance(track?.camelotKey ?? null, nextTrack.camelotKey)
      : null,
  };
});
const durationMs = planDurationMs(plan.entries, plan);
await runtime.close();
console.log(
  JSON.stringify(
    {
      planId: plan.id,
      name: plan.name,
      tracks: rows.length,
      durationMs: Math.round(durationMs),
      selection: {
        seed: explanation.seed,
        historyMode: explanation.variety?.historyMode,
        referencePlans: explanation.variety?.referencePlanIds.length,
        repeatedTracks: explanation.variety?.repeatedTracks,
        repeatedPairs: explanation.variety?.repeatedPairs,
        openerSearch: explanation.openerSearch,
        edited: explanation.edited,
      },
      keyed: rows.filter((row) => row.key).length,
      keyClashJoins: rows.filter((row) => row.keyClash).length,
      rows,
    },
    null,
    2,
  ),
);
