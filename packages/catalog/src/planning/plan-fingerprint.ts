import { createHash } from "node:crypto";

import type { SetPlanV1 } from "@dnb-crate/domain";

const RESOLVED_JOIN_EPHEMERAL_KEYS = new Set([
  "outgoingEntryId",
  "incomingEntryId",
  "transitionId",
]);

function canonicalizeValue(value: unknown, insideResolvedJoin = false): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, insideResolvedJoin));
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort((a, b) => a.localeCompare(b));
  const out: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    if (insideResolvedJoin && RESOLVED_JOIN_EPHEMERAL_KEYS.has(key)) {
      continue;
    }
    const child = record[key];
    if (child === undefined) {
      continue;
    }
    const nextInside = insideResolvedJoin || key === "resolvedJoin" || key === "joinResolution";
    out[key] = canonicalizeValue(child, nextInside);
  }
  return out;
}

export type NormalizedPlanForComparison = {
  schemaVersion: SetPlanV1["schemaVersion"];
  targetDurationMs: number;
  targetBpm: number | null;
  requestedArc: SetPlanV1["requestedArc"];
  qualityPolicy: SetPlanV1["qualityPolicy"] | null;
  entries: Array<{
    order: number;
    trackId: string;
    sourceStartMs: number;
    sourceEndMs: number;
    timelineStartMs: number;
    playbackRate: number;
    rateSource: "pinned" | null;
    gainDb: number;
    gainSource: "pinned" | "derived" | null;
    gainTrackId: string | null;
    gainPolicy: number | null;
    transitionToNext: {
      type: string;
      durationMs: number;
      outgoingCuePointId: string | null;
      incomingCuePointId: string | null;
      parameters: unknown;
    } | null;
  }>;
};

/**
 * W1.6: canonicalize a saved plan for full determinism comparisons.
 * Drops generated ids (`id`, entry/transition ids, contract entry/transition
 * ids), timestamps, and the display name while preserving track order,
 * track ids, source windows, playback rates and rate provenance, gains and
 * gain provenance, transition types/durations/cues, and key-sorted parameters
 * (including `resolvedJoin`).
 */
export function normalizePlanForComparison(plan: SetPlanV1): NormalizedPlanForComparison {
  const entries = [...plan.entries]
    .sort((a, b) => a.order - b.order)
    .map((entry) => ({
      order: entry.order,
      trackId: entry.trackId,
      sourceStartMs: entry.sourceStartMs,
      sourceEndMs: entry.sourceEndMs,
      timelineStartMs: entry.timelineStartMs,
      playbackRate: entry.playbackRate,
      rateSource: entry.rateSource ?? null,
      gainDb: entry.gainDb,
      gainSource: entry.gainSource ?? null,
      gainTrackId: entry.gainTrackId ?? null,
      gainPolicy: entry.gainPolicy ?? null,
      transitionToNext: entry.transitionToNext
        ? {
            type: entry.transitionToNext.type,
            durationMs: entry.transitionToNext.durationMs,
            outgoingCuePointId: entry.transitionToNext.outgoingCuePointId,
            incomingCuePointId: entry.transitionToNext.incomingCuePointId,
            parameters: canonicalizeValue(entry.transitionToNext.parameters),
          }
        : null,
    }));
  return {
    schemaVersion: plan.schemaVersion,
    targetDurationMs: plan.targetDurationMs,
    targetBpm: plan.targetBpm,
    requestedArc: plan.requestedArc,
    qualityPolicy: plan.qualityPolicy ?? null,
    entries,
  };
}

/** SHA-256 hex digest of the canonicalized plan (W1.6). */
export function planFingerprint(plan: SetPlanV1): string {
  return createHash("sha256")
    .update(JSON.stringify(normalizePlanForComparison(plan)))
    .digest("hex");
}
