import type { PlanningConstraints, SetPlanV1 } from "./planning.ts";

/** W3.1 (Decision D4): default repair budgets. */
export const REPAIR_MAX_ALTERNATIVES_PER_JOIN = 3;
export const REPAIR_MAX_FULL_RENDERS = 2;

export type RepairDiagnosisClass = "STORED_GRID_RESIDUAL" | "LOUDNESS_CONTINUITY";

export type RepairRemedyKind =
  "sequence-gains" | "next-candidate" | "treatment-change" | "replace-track";

/** Least-disruptive ordered remedy list per failure class (W3.1). */
export function orderedRemediesFor(diagnosis: RepairDiagnosisClass): readonly RepairRemedyKind[] {
  if (diagnosis === "STORED_GRID_RESIDUAL") {
    return ["next-candidate", "treatment-change", "replace-track"];
  }
  return ["sequence-gains", "next-candidate", "replace-track"];
}

export type JoinPinCheck = {
  pinned: boolean;
  incomingPinned: boolean;
  outgoingPinned: boolean;
  reason: string | null;
};

/**
 * W3.1: check whether a join or either of its entries carries an explicit user
 * pin (required track/transition, applied recipe, pinned rate/gain, start/end
 * track). Automatic repair never alters user pins.
 */
export function isJoinPinned(
  plan: SetPlanV1,
  joinOrder: number,
  constraints?: PlanningConstraints | null,
): JoinPinCheck {
  const entries = [...plan.entries].sort((a, b) => a.order - b.order);
  const outgoing = entries[joinOrder];
  const incoming = entries[joinOrder + 1];
  if (!outgoing || !incoming) {
    return {
      pinned: true,
      incomingPinned: true,
      outgoingPinned: true,
      reason: "join out of range",
    };
  }
  const params = outgoing.transitionToNext?.parameters as Record<string, unknown> | undefined;
  if (typeof params?.appliedRecipeId === "string" && params.appliedRecipeId.length > 0) {
    return {
      pinned: true,
      incomingPinned: true,
      outgoingPinned: true,
      reason: `join ${joinOrder} carries applied recipe ${params.appliedRecipeId}`,
    };
  }
  const requiredPair = constraints?.requiredTransitions?.some(
    (req) =>
      req.outgoingTrackId === outgoing.trackId &&
      req.incomingTrackId === incoming.trackId &&
      req.strength !== "preferred",
  );
  if (requiredPair) {
    return {
      pinned: true,
      incomingPinned: true,
      outgoingPinned: true,
      reason: `join ${joinOrder} is a required transition`,
    };
  }
  const requiredSet = new Set(constraints?.requiredTrackIds ?? []);
  const outPinned =
    outgoing.rateSource === "pinned" ||
    outgoing.gainSource === "pinned" ||
    requiredSet.has(outgoing.trackId) ||
    constraints?.startTrackId === outgoing.trackId ||
    constraints?.endTrackId === outgoing.trackId;
  const inPinned =
    incoming.rateSource === "pinned" ||
    incoming.gainSource === "pinned" ||
    requiredSet.has(incoming.trackId) ||
    constraints?.startTrackId === incoming.trackId ||
    constraints?.endTrackId === incoming.trackId;
  const bothPinned = outPinned && inPinned;
  return {
    pinned: bothPinned,
    incomingPinned: inPinned,
    outgoingPinned: outPinned,
    reason: bothPinned ? `join ${joinOrder} is pinned on both outgoing and incoming entries` : null,
  };
}
