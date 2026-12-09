import type { FrozenJoinEvidence } from "./render.ts";

export function beatsInWindow(
  beats: number[],
  startMs: number,
  endMs: number,
  padMs = 12_000,
): number[] {
  return beats.filter((time) => time >= startMs - padMs && time <= endMs + padMs);
}

function onsetEnvelope(
  beats: number[],
  overlapStartMs: number,
  rate: number,
  windowMs: number,
  hopMs: number,
): number[] {
  const bins = Math.max(1, Math.round(windowMs / hopMs));
  const env = new Array<number>(bins).fill(0);
  const safeRate = rate > 0 ? rate : 1;
  for (const beat of beats) {
    const outputMs = (beat - overlapStartMs) / safeRate;
    if (outputMs < 0 || outputMs >= windowMs) {
      continue;
    }
    const index = Math.min(bins - 1, Math.floor(outputMs / hopMs));
    env[index] = (env[index] ?? 0) + 1;
  }
  return env;
}

function residualFromBeatGrids(
  outgoingBeats: number[],
  incomingBeats: number[],
  outgoingOverlapStartMs: number,
  incomingOverlapStartMs: number,
  outgoingRate: number,
  incomingRate: number,
  periodMs: number,
): number | null {
  if (outgoingBeats.length < 4 || incomingBeats.length < 4) {
    return null;
  }
  const hop = 20;
  const windowMs = Math.min(8000, Math.max(periodMs * 2, 4000));
  const outEnv = onsetEnvelope(outgoingBeats, outgoingOverlapStartMs, outgoingRate, windowMs, hop);
  const inEnv = onsetEnvelope(incomingBeats, incomingOverlapStartMs, incomingRate, windowMs, hop);
  if (outEnv.every((value) => value === 0) || inEnv.every((value) => value === 0)) {
    return null;
  }
  const halfBeatMs = 160;
  const maxLag = Math.max(1, Math.round(Math.min(periodMs / 2, halfBeatMs) / hop));
  let bestLag = 0;
  let best = Number.NEGATIVE_INFINITY;
  let zero = 0;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    for (let i = 0; i < outEnv.length; i += 1) {
      const j = i + lag;
      if (j < 0 || j >= inEnv.length) {
        continue;
      }
      sum += outEnv[i]! * inEnv[j]!;
    }
    if (lag === 0) {
      zero = sum;
    }
    if (sum > best) {
      best = sum;
      bestLag = lag;
    }
  }
  if (bestLag === 0 || best < zero * 1.25) {
    return 0;
  }
  return Math.round(bestLag * hop);
}

/**
 * Shared pure stored-grid consistency metric (W2.0): used by BOTH the
 * post-render checker (`render/check-metrics.ts`) and the pre-render planner
 * (`W2.1`) so predicted and measured stored-grid residuals compute the exact
 * same function.
 */
export function storedGridResidualMs(
  downbeatOffsetMs: number | null,
  outgoingBeats: number[],
  incomingBeats: number[],
  outgoingOverlapStartMs: number,
  incomingOverlapStartMs: number,
  outgoingRate: number,
  incomingRate: number,
  periodMs: number | null,
  onsetLockBeats: number | null = null,
): number | null {
  void downbeatOffsetMs;
  void onsetLockBeats;
  const wrapMs = periodMs && periodMs > 0 ? periodMs : 345;
  return residualFromBeatGrids(
    outgoingBeats,
    incomingBeats,
    outgoingOverlapStartMs,
    incomingOverlapStartMs,
    outgoingRate,
    incomingRate,
    wrapMs,
  );
}

export function storedGridFromEvidence(
  evidence: Pick<FrozenJoinEvidence, "outgoingBeatsMs" | "incomingBeatsMs"> | undefined,
  outgoingOverlapStartMs: number,
  incomingOverlapStartMs: number,
  outgoingRate: number,
  incomingRate: number,
  downbeatOffsetMs: number | null,
  periodMs: number | null,
  onsetLockBeats: number | null = null,
): {
  residualMs: number | null;
  source: "frozen-manifest" | "missing";
  kind: "stored-grid-consistency";
} {
  if (!evidence || evidence.outgoingBeatsMs.length < 4 || evidence.incomingBeatsMs.length < 4) {
    return { residualMs: null, source: "missing", kind: "stored-grid-consistency" };
  }
  return {
    residualMs: storedGridResidualMs(
      downbeatOffsetMs,
      evidence.outgoingBeatsMs,
      evidence.incomingBeatsMs,
      outgoingOverlapStartMs,
      incomingOverlapStartMs,
      outgoingRate,
      incomingRate,
      periodMs,
      onsetLockBeats,
    ),
    source: "frozen-manifest",
    kind: "stored-grid-consistency",
  };
}
