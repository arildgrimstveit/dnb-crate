import { parseEbur128, type ProcessRunner } from "@dnb-crate/audio-renderer";
import {
  LOUDNESS_STEP_SEVERE_LU,
  LOUDNESS_STEP_VERIFY_BUDGET_LU,
  RENDER_DURATION_TOLERANCE_MS,
  beatsInWindow,
  camelotDistance as camelotWheelDistance,
  finiteNumber,
  storedGridFromEvidence,
  storedGridResidualMs,
  type FrozenJoinEvidence,
} from "@dnb-crate/domain";

export { beatsInWindow, storedGridFromEvidence, storedGridResidualMs };

export function paramNumber(
  parameters: Record<string, number | string | boolean | object> | undefined,
  key: string,
): number | null {
  const value = parameters?.[key];
  return typeof value === "number" ? finiteNumber(value) : null;
}

export function paramString(
  parameters: Record<string, number | string | boolean | object> | undefined,
  key: string,
): string | null {
  const value = parameters?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function firstDropMs(
  sections: Array<{ type: string; startMs: number }> | undefined,
): number | null {
  const drop = sections?.find((section) => section.type === "drop");
  return drop ? drop.startMs : null;
}

/**
 * Manifest coordinate contract (F1, repository review 2026-10-08):
 * `sourceStartMs`/`sourceEndMs` on every manifest track are the renderer's
 * **placed** source coordinates. The downbeat alignment transform is already
 * baked into them — into the incoming start when the shift was feasible
 * (`bakeWindowAlignment` at planning time, `applyAlignmentOffset` at render
 * time), or into the outgoing end when the negative-start fallback moved the
 * outgoing side instead. Every renderer that writes this manifest schema
 * mutates the stored window before the manifest is produced, so the placed
 * intervals are authoritative for both branches.
 *
 * `downbeatOffsetMs`, `alignmentPeriodMs`, `alignmentMode` and
 * `onsetLockBeats` record HOW alignment was achieved. They are provenance,
 * never transforms to re-apply: adding the recorded offset to a placed
 * incoming start double-applies it and reads a phantom residual of
 * `wrapDelta(offset, beatPeriod)` on every aligned join with a nonzero
 * offset.
 */
export function placedIncomingOverlapStartMs(
  manifestIncomingStartMs: number,
  recordedDownbeatOffsetMs: number | null,
): number {
  // Deliberately ignores the recorded offset: see the contract above. The
  // parameter stays so every caller must acknowledge the recorded value is
  // provenance, and so tests can pin that it is not applied here.
  void recordedDownbeatOffsetMs;
  return manifestIncomingStartMs;
}

export function evaluateDurationError(
  outputDurationMs: number,
  plannedDurationMs: number | null,
  kind: "preview" | "full",
): { errorMs: number | null; status: "pass" | "warning" | "fail" | "unmeasured" } {
  if (plannedDurationMs == null) {
    return { errorMs: null, status: "unmeasured" };
  }
  const errorMs = outputDurationMs - plannedDurationMs;
  if (Math.abs(errorMs) <= RENDER_DURATION_TOLERANCE_MS) {
    return { errorMs, status: "pass" };
  }
  const strictHour = kind === "full" && plannedDurationMs >= 5 * 60_000;
  return { errorMs, status: strictHour ? "fail" : "warning" };
}

/** Job-completion rule: a full render must match the plan within 1000 ms. */
export function fullRenderDurationFailure(
  outputDurationMs: number,
  plannedDurationMs: number,
): string | null {
  const delta = Math.abs(outputDurationMs - plannedDurationMs);
  if (delta <= RENDER_DURATION_TOLERANCE_MS) {
    return null;
  }
  return `Output duration ${outputDurationMs}ms differs from plan ${plannedDurationMs}ms by ${delta}ms (tolerance ${RENDER_DURATION_TOLERANCE_MS}ms).`;
}

export function freezeJoinEvidence(input: {
  outgoingTrackId: string;
  incomingTrackId: string;
  outgoingAnalysisVersion: string | null;
  incomingAnalysisVersion: string | null;
  outgoingBeatsMs: number[];
  incomingBeatsMs: number[];
  outgoingSourceStartMs: number;
  outgoingSourceEndMs: number;
  incomingSourceStartMs: number;
  incomingSourceEndMs: number;
  outgoingCamelotKey: string | null;
  incomingCamelotKey: string | null;
  outgoingAudioEndMs: number | null;
  outgoingTailEnergy: number | null;
  incomingHeadEnergy: number | null;
  incomingDropMs: number | null;
  recipeVersion: number | null;
  intent: FrozenJoinEvidence["intent"];
}): FrozenJoinEvidence {
  return {
    outgoingTrackId: input.outgoingTrackId,
    incomingTrackId: input.incomingTrackId,
    outgoingAnalysisVersion: input.outgoingAnalysisVersion,
    incomingAnalysisVersion: input.incomingAnalysisVersion,
    outgoingBeatsMs: beatsInWindow(
      input.outgoingBeatsMs,
      input.outgoingSourceStartMs,
      input.outgoingSourceEndMs,
    ),
    incomingBeatsMs: beatsInWindow(
      input.incomingBeatsMs,
      input.incomingSourceStartMs,
      input.incomingSourceEndMs,
    ),
    outgoingCamelotKey: input.outgoingCamelotKey,
    incomingCamelotKey: input.incomingCamelotKey,
    outgoingAudioEndMs: input.outgoingAudioEndMs,
    outgoingTailEnergy: input.outgoingTailEnergy,
    incomingHeadEnergy: input.incomingHeadEnergy,
    incomingDropMs: input.incomingDropMs,
    recipeVersion: input.recipeVersion,
    intent: input.intent,
  };
}

export function plannedLevelStepLu(
  outgoingLufs: number | null,
  incomingLufs: number | null,
  outgoingGainDb: number | null,
  incomingGainDb: number | null,
): number | null {
  if (outgoingLufs == null || incomingLufs == null) {
    return null;
  }
  return Number(
    (incomingLufs + (incomingGainDb ?? 0) - (outgoingLufs + (outgoingGainDb ?? 0))).toFixed(2),
  );
}

export type JoinLevelStepVerdict = {
  status: "pass" | "review" | "fail" | "unmeasured";
  reason: string | null;
};

/**
 * L00 (19 October loudness investigation): verdict for one join's
 * MEASURED endpoint level step under the loudness-continuity policy —
 * at most 2 LU for automatic verification, above 3 LU severe, in either
 * direction. This is the containment gate the reported incident
 * (-6.5 LU) and its opener (+4.5 LU) escaped while their whole-track
 * planned arithmetic passed the legacy 5 LU gate. A missing or invalid
 * measurement is "unmeasured" — treated exactly like review: it can
 * never become an automatic pass, and the reason names the process
 * failure. Thresholds come from the incident handoff and must not be
 * loosened to make a fixture green; L05 replaces the endpoint metric
 * with the complete beat/phrase-aware profile.
 */
export function evaluateJoinLevelStepLu(measuredStepLu: number | null): JoinLevelStepVerdict {
  if (measuredStepLu == null || !Number.isFinite(measuredStepLu)) {
    return {
      status: "unmeasured",
      reason:
        "level step unmeasured: endpoint measurement missing or invalid (process failure); review required, never an automatic pass",
    };
  }
  const magnitude = Math.abs(measuredStepLu);
  const signed = `${measuredStepLu > 0 ? "+" : ""}${measuredStepLu.toFixed(2)}`;
  if (magnitude > LOUDNESS_STEP_SEVERE_LU) {
    return {
      status: "fail",
      reason: `measured level step ${signed} LU is a severe loudness discontinuity (above ${LOUDNESS_STEP_SEVERE_LU} LU)`,
    };
  }
  if (magnitude > LOUDNESS_STEP_VERIFY_BUDGET_LU) {
    return {
      status: "review",
      reason: `measured level step ${signed} LU exceeds the ${LOUDNESS_STEP_VERIFY_BUDGET_LU} LU verification budget (repair or review required)`,
    };
  }
  return { status: "pass", reason: null };
}

export function joinCamelotDistance(
  outgoingKey: string | null,
  incomingKey: string | null,
): number | null {
  return camelotWheelDistance(outgoingKey, incomingKey);
}

export async function measureLevelStepLu(
  runner: ProcessRunner,
  ffmpegPath: string,
  mixPath: string,
  overlapAtMs: number,
  mixDurationMs: number,
  overlapMs = 0,
): Promise<number | null> {
  const windowMs = 10_000;
  const beforeStart = Math.max(0, overlapAtMs - windowMs);
  const afterCandidate = overlapAtMs + Math.max(0, overlapMs);
  const afterStart = Math.min(Math.max(0, mixDurationMs - windowMs), afterCandidate);
  const before = await measureWindowLufs(runner, ffmpegPath, mixPath, beforeStart, windowMs);
  const after = await measureWindowLufs(runner, ffmpegPath, mixPath, afterStart, windowMs);
  if (before == null || after == null) {
    return null;
  }
  return Number((after - before).toFixed(2));
}

async function measureWindowLufs(
  runner: ProcessRunner,
  ffmpegPath: string,
  filePath: string,
  startMs: number,
  durationMs: number,
): Promise<number | null> {
  try {
    const result = await runner.run({
      executable: ffmpegPath,
      args: [
        "-nostdin",
        "-hide_banner",
        "-ss",
        (startMs / 1000).toFixed(3),
        "-t",
        (durationMs / 1000).toFixed(3),
        "-i",
        filePath,
        "-af",
        "ebur128=peak=true",
        "-f",
        "null",
        "-",
      ],
    });
    return parseEbur128(`${result.stderr}\n${result.stdout}`).integratedLufs;
  } catch {
    return null;
  }
}
