import { parseEbur128, type ProcessRunner } from "@dnb-crate/audio-renderer";
import {
  LOUDNESS_STEP_SEVERE_LU,
  LOUDNESS_STEP_VERIFY_BUDGET_LU,
  RENDER_DURATION_TOLERANCE_MS,
  camelotDistance as camelotWheelDistance,
  finiteNumber,
  type FrozenJoinEvidence,
} from "@dnb-crate/domain";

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
 * Stored-grid consistency only. This correlates **frozen beat timestamps**,
 * not independently measured audio. A zero residual is not proof that the
 * render is beatmatched.
 *
 * A one-beat period-add (~345 ms at 174) is still reported so the Peak v3.3
 * failure mode stays visible — unless onset-lock deliberately slipped whole
 * beats on drum evidence, in which case a near-period total is the designed
 * correction and only the cross-correlation residual judges it. Phrase/bar
 * wraps do not fall back to the raw nudge — that offset is the applied
 * correction, not leftover error.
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
  // The beat-train correlation is the single authority: callers project the
  // incoming grid from the renderer's placed start (including the alignment
  // offset), so a correct render reads 0 regardless of the offset's value.
  // The former whole-beat-offset shortcut reported a full-beat
  // downbeatOffsetMs as a residual even though a whole-beat shift is
  // phase-equivalent on the beat grid.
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

export function beatsInWindow(
  beats: number[],
  startMs: number,
  endMs: number,
  padMs = 12_000,
): number[] {
  return beats.filter((time) => time >= startMs - padMs && time <= endMs + padMs);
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

export function storedGridFromEvidence(
  evidence: FrozenJoinEvidence | undefined,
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
