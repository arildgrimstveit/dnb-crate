import {
  JOIN_DEATH_VALLEY_BARS,
  PLANNER_OPENER_ATTEMPTS,
  RENDER_CHECK_RESIDUAL_FAIL_MS,
  durationToleranceMs,
  type PlanExplanation,
  type ResolvedJoinContext,
  type SetPlanV1,
  type TransitionPlan,
} from "@dnb-crate/domain";
import { planDurationMs } from "./timeline.ts";

type Draft = {
  plan: SetPlanV1;
  explanation: PlanExplanation;
  partial: boolean;
  partialReasons: string[];
};

/** Ranking only. Use actual placed evidence rather than scoring the file
 * head/tail proxies a second time. Unknown measurements stay neutral. */
function joinRisk(join: TransitionPlan) {
  const p = join.parameters;
  const confidence = (p.resolvedJoin as ResolvedJoinContext | undefined)?.alignment.confidence;
  const residual =
    typeof p.predictedResidualMs === "number"
      ? Math.abs(p.predictedResidualMs) / RENDER_CHECK_RESIDUAL_FAIL_MS
      : 0;
  const valley =
    typeof p.continuityValleyBars === "number"
      ? Math.min(1, p.continuityValleyBars / JOIN_DEATH_VALLEY_BARS)
      : 0;
  return (
    residual +
    valley +
    (confidence != null && confidence < 0.5 ? 1 : 0) +
    (p.barCount === 8 ? 0.5 : 0)
  );
}

/** Compare two complete routes if possible, keeping the existing rescue
 * budget for infeasible openers. Never trade a hard constraint for points. */
export function choosePlan(
  first: Draft,
  alternate: (index: number) => Draft,
  goals: string[],
  compareComplete: boolean,
  explorationWeight: number,
): Draft {
  const target = first.plan.targetDurationMs;
  const tolerance = durationToleranceMs(target);
  function assess(draft: Draft) {
    const { plan, explanation, partial } = draft;
    const ids = plan.entries.map((e) => e.trackId);
    const durationMs = planDurationMs(plan.entries, plan);
    const delta = Math.abs(durationMs - target);
    const missing =
      goals.filter((id) => !ids.includes(id)).length +
      (plan.planningConstraints?.requiredTransitions ?? []).filter((r) => {
        if (r.strength === "preferred") return false;
        const i = ids.indexOf(r.outgoingTrackId);
        return i < 0 || ids[i + 1] !== r.incomingTrackId;
      }).length;
    const risks = plan.entries.flatMap((e) =>
      e.transitionToNext ? [joinRisk(e.transitionToNext)] : [],
    );
    const worst = Math.max(0, ...risks);
    const fit =
      explanation.selected.reduce((sum, row) => {
        const c = row.score.components;
        return (
          sum +
          c.mood +
          c.subgenre +
          c.energy +
          c.rating +
          c.preferredArtist +
          c.feedback +
          c.recentlyUsed +
          c.exploration
        );
      }, 0) / Math.max(1, ids.length);
    const merit =
      fit -
      2 * worst -
      risks.reduce((a, b) => a + b, 0) / Math.max(1, risks.length) -
      Math.min(1, delta / tolerance);
    return {
      draft,
      missing,
      partial,
      missMs: Math.max(0, delta - tolerance),
      merit,
      summary: {
        openerTrackId: ids[0] ?? null,
        durationMs,
        partial,
        merit,
        weakestJoinPenalty: worst,
      },
    };
  }
  let best = assess(first);
  const attempts = [best.summary];
  const ready = (a: typeof best) => !a.missing && !a.partial && !a.missMs;
  function improves(candidate: typeof best) {
    if (candidate.missing !== best.missing) return candidate.missing < best.missing;
    if (candidate.partial !== best.partial) return !candidate.partial;
    if (candidate.missMs !== best.missMs) return candidate.missMs < best.missMs;
    // Keep the seeded choice on close calls rather than collapsing several
    // seeds onto the same marginally higher-scoring alternative.
    return candidate.merit > best.merit + explorationWeight;
  }
  for (let i = 1; i <= PLANNER_OPENER_ATTEMPTS; i++) {
    if (ready(best) && (!compareComplete || attempts.length >= 2)) break;
    const other = assess(alternate(i));
    attempts.push(other.summary);
    if (improves(other)) best = other;
  }
  if (attempts.length > 1) best.draft.explanation.openerSearch = attempts;
  return best.draft;
}
