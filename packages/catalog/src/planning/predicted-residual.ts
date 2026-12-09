import {
  beatsInWindow,
  outputToSourceMs,
  storedGridFromEvidence,
  type SetPlanEntry,
} from "@dnb-crate/domain";

export type PredictedResidualSource = "stored-beats" | "missing";

export type PredictedResidualResult = {
  residualMs: number | null;
  source: PredictedResidualSource;
};

/**
 * W2.1: predict `storedGridResidualMs` at plan time from the EXACT placed
 * source windows, playback rates, overlap length, and stored beat grids that
 * render will freeze into `FrozenJoinEvidence`. Uses the shared domain
 * `storedGridFromEvidence` so planner and checker execute one formula.
 */
export function predictJoinResidualMs(input: {
  outgoingBeatsMs: number[];
  incomingBeatsMs: number[];
  outgoingSourceStartMs: number;
  outgoingSourceEndMs: number;
  incomingSourceStartMs: number;
  incomingSourceEndMs: number;
  overlapMs: number;
  outgoingRate: number;
  incomingRate: number;
  downbeatOffsetMs: number | null;
  alignmentPeriodMs: number | null;
  onsetLockBeats: number | null;
}): PredictedResidualResult {
  if (
    input.outgoingBeatsMs.length < 4 ||
    input.incomingBeatsMs.length < 4 ||
    input.overlapMs <= 0
  ) {
    return { residualMs: null, source: "missing" };
  }
  const outgoingBeats = beatsInWindow(
    input.outgoingBeatsMs,
    input.outgoingSourceStartMs,
    input.outgoingSourceEndMs,
  );
  const incomingBeats = beatsInWindow(
    input.incomingBeatsMs,
    input.incomingSourceStartMs,
    input.incomingSourceEndMs,
  );
  if (outgoingBeats.length < 4 || incomingBeats.length < 4) {
    return { residualMs: null, source: "missing" };
  }
  const outgoingOverlapStartMs =
    input.outgoingSourceEndMs - outputToSourceMs(input.overlapMs, input.outgoingRate);
  const incomingOverlapStartMs = input.incomingSourceStartMs;
  const computed = storedGridFromEvidence(
    { outgoingBeatsMs: outgoingBeats, incomingBeatsMs: incomingBeats },
    outgoingOverlapStartMs,
    incomingOverlapStartMs,
    input.outgoingRate,
    input.incomingRate,
    input.downbeatOffsetMs,
    input.alignmentPeriodMs,
    input.onsetLockBeats,
  );
  return {
    residualMs: computed.residualMs,
    source: computed.source === "frozen-manifest" ? "stored-beats" : "missing",
  };
}

/**
 * Stamp `predictedResidualMs` and `predictedResidualSource` on every aligned
 * transition of a built entry sequence (W2.1).
 */
export function stampPredictedResiduals(
  entries: SetPlanEntry[],
  beatsByTrackId: Map<string, number[]>,
): SetPlanEntry[] {
  for (let i = 0; i + 1 < entries.length; i += 1) {
    const outgoing = entries[i]!;
    const incoming = entries[i + 1]!;
    const transition = outgoing.transitionToNext;
    if (!transition || (transition.type !== "phrase_mix" && transition.type !== "bass_swap")) {
      continue;
    }
    const params = transition.parameters as Record<string, unknown>;
    const predicted = predictJoinResidualMs({
      outgoingBeatsMs: beatsByTrackId.get(outgoing.trackId) ?? [],
      incomingBeatsMs: beatsByTrackId.get(incoming.trackId) ?? [],
      outgoingSourceStartMs: outgoing.sourceStartMs,
      outgoingSourceEndMs: outgoing.sourceEndMs,
      incomingSourceStartMs: incoming.sourceStartMs,
      incomingSourceEndMs: incoming.sourceEndMs,
      overlapMs: transition.durationMs,
      outgoingRate: outgoing.playbackRate,
      incomingRate: incoming.playbackRate,
      downbeatOffsetMs:
        typeof params.downbeatOffsetMs === "number" ? params.downbeatOffsetMs : null,
      alignmentPeriodMs:
        typeof params.alignmentPeriodMs === "number" ? params.alignmentPeriodMs : null,
      onsetLockBeats: typeof params.onsetLockBeats === "number" ? params.onsetLockBeats : null,
    });
    entries[i] = {
      ...outgoing,
      transitionToNext: {
        ...transition,
        parameters: {
          ...params,
          ...(predicted.residualMs != null ? { predictedResidualMs: predicted.residualMs } : {}),
          predictedResidualSource: predicted.source,
        } as unknown as typeof transition.parameters,
      },
    };
  }
  return entries;
}
