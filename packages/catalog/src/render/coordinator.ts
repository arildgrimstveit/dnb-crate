import { access, mkdir, rename, stat, readFile, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

import {
  APP_VERSION,
  DEFAULT_LOUDNESS_TARGET_LUFS,
  DEFAULT_PREVIEW_WINDOW_MS,
  DEFAULT_RENDER_CHANNELS,
  DEFAULT_RENDER_EDGE_FADE_MS,
  DEFAULT_RENDER_OUTPUT_EXTENSION,
  DEFAULT_RENDER_OUTPUT_FORMAT,
  DEFAULT_RENDER_SAMPLE_RATE_HZ,
  DEFAULT_RENDER_WORKER_LIMIT,
  DEFAULT_TRUE_PEAK_CEILING_DB,
  DomainError,
  LOUDNESS_MEASUREMENT_POLICY_ID,
  LOUDNESS_STEP_AIM_LU,
  LOUDNESS_STEP_SEVERE_LU,
  LOUDNESS_STEP_VERIFY_BUDGET_LU,
  MIN_ANALYSIS_CONFIDENCE,
  RENDER_CHECK_LEVEL_STEP_FAIL_LU,
  RENDER_CHECK_RESIDUAL_FAIL_MS,
  AUDIO_ENGINE_ID,
  RENDERER_VERSION,
  LISTEN_RENDER_BIT_DEPTH,
  listenRenderRelPath,
  analyzerVersionLessThan,
  assertPlaybackRate,
  clampMixPresetParams,
  resolveRenderPhraseShape,
  expandPreset,
  normalizePhraseBars,
  outputToSourceMs,
  isDomainError,
  sectionAtMs,
  sequentialHandoffLabel,
  resolvePlanRateRegionsVersion,
  resolveRateRegions,
  outputPositionToSourceMs,
  type AppConfig,
  type AutomationEvent,
  type BpmSource,
  type KeySource,
  type Logger,
  type MixPresetParams,
  type RenderJob,
  type RenderJobStatus,
  type RenderManifestTrack,
  type RenderManifestV1,
  type RenderReadiness,
  type SetPlanEntry,
  type SetPlanV1,
  type Track,
  type TransitionType,
  type ValidateSetPlanResult,
  type ValidationIssue,
  effectiveEnergy,
  resolveCanonicalKeyConfidence,
} from "@dnb-crate/domain";
import {
  detectFfmpeg,
  resolveRubberbandCli,
  ffmpegAlignedReady,
  ffmpegMixReady,
  requireAlignedFfmpeg,
  requireFfmpeg,
  renderMix,
  measureLoudness,
  encodeListenFlac,
  listenCopyFailureReason,
  LISTEN_DITHER_COMPENSATION_MAX_DB,
  LISTEN_DITHER_COMPENSATION_MARGIN_DB,
  applyAlignmentOffset,
  planAlignmentOffsetMs,
  mixTagsFromTracklist,
  parseSilenceSpans,
  sha256File,
  sha256Json,
  trackCredit,
  type FfmpegBinaries,
  type MixSegment,
  type MixTransitionSpec,
  type ProcessRunner,
} from "@dnb-crate/audio-renderer";

import { assertFrozenAudioIdentity, hashRubberbandCli } from "./engine-identity.ts";
import { runSourceDeckProbes } from "./deck-probe.ts";
import {
  evaluateDurationError,
  firstDropMs,
  freezeJoinEvidence,
  fullRenderDurationFailure,
  joinCamelotDistance,
  paramNumber,
  paramString,
  placedIncomingOverlapStartMs,
  plannedLevelStepLu,
  storedGridFromEvidence,
} from "./check-metrics.ts";
import {
  evaluateJoinOutputLoudness,
  measureOutputLoudnessCurve,
  outputBarMs,
  type OutputJoinLevelCheck,
} from "./loudness-check.ts";
import { fingerprintFile } from "../fingerprint.ts";
import { resolveLibraryRoots } from "../scanner.ts";
import { isPathInsideAnyRoot, isPathInsideRoot } from "../paths.ts";
import { sectionEnergyAt } from "../planning/cues.ts";
import { planDurationMs, plannedMixDurationMs, playableOutputMs } from "../planning/timeline.ts";
import { validateSetPlan } from "../planning/validate.ts";
import {
  analysisForTimeline,
  isFrozenSnapshot,
  resolveFrozenEvidence,
  resolveTrackEvidence,
  snapshotTrackEvidence,
  type FrozenRenderSettings,
} from "../evidence.ts";
import type { TrackRepository } from "../repository.ts";
import type { FrozenRenderRequest } from "../render-job-repository.ts";
import type { SetPlanRepository } from "../set-plan-repository.ts";
import type { RenderJobRepository, StoredRenderJob } from "../render-job-repository.ts";
import type { AnalysisRepository } from "../analysis-repository.ts";
import { diagnoseRenderedMix } from "./audio-diagnostics.ts";

export type RenderCheckJoin = {
  order: number;
  outgoingTitle: string;
  incomingTitle: string;
  template: string;
  barCount: number | null;
  phraseShape: string | null;
  exitKind: string | null;
  mixOutMs: number | null;
  mixInMs: number | null;
  incomingDropMs: number | null;
  outgoingLufs: number | null;
  incomingLufs: number | null;
  outgoingGainDb: number;
  incomingGainDb: number;
  camelotDistance: number | null;
  residualMs: number | null;
  storedGridResidualMs: number | null;
  /** W2.1: pre-render predicted residual from the frozen plan transition (null if absent). */
  predictedResidualMs?: number | null;
  /** W2.1: advisory note when predicted and measured residuals differ by > 5 ms. */
  predictorDisagreement?: string | null;
  residualKind: "stored-grid-consistency";
  evidenceSource: "frozen-manifest" | "missing";
  /**
   * Independent beat-alignment verification of the rendered audio. The
   * mixed-decode scan can never set this to "pass": without deck-attributed
   * probes it has no alignment evidence, so inconclusive results surface as
   * "unmeasured" with a reason instead of clearing a stored-grid failure.
   * "pass"/"review"/"fail" are reserved for the calibrated independent
   * verifier.
   */
  audioStatus: "unmeasured" | "pass" | "review" | "fail";
  /** Why independent alignment verification is unavailable for this join. */
  audioUnmeasuredReason: string | null;
  /** Measured mix-quality findings (stutter, clipping, holes, clicks). */
  audioFindings: string[];
  /** S9 stage 1: full source-deck probe provenance and measurement for
   * this join — what was attempted, from which intervals, how much
   * evidence locked, and the verifier's numbers — instead of the reduced
   * status/reason pair. Null when no probe was attempted. */
  sourceDeckProbe: {
    mode: "fast" | "full";
    /** Probe source intervals per deck (source-time ms). */
    outgoingInterval: { startMs: number; durationMs: number };
    incomingInterval: { startMs: number; durationMs: number };
    /** Raw kick-band onsets decoded per deck (before grid locking). */
    outgoingOnsetCount: number;
    incomingOnsetCount: number;
    /** Onsets that locked to their own deck's projected grid. */
    outgoingLockedCount: number;
    incomingLockedCount: number;
    /** The verifier's full measurement (offset, drift halves, confidence). */
    verification: {
      status: "pass" | "fail" | "review" | "unmeasured";
      deckOffsetMs: number | null;
      startHalfOffsetMs: number | null;
      endHalfOffsetMs: number | null;
      confidence: string;
    };
    /** The probed bytes verified against the render's frozen content hash
     * ("verified") or the verification outcome when they could not be. */
    sourceIdentity: "verified" | "mismatch" | "no-frozen-hash" | "unreadable";
  } | null;
  /** Level step from the planned (frozen) LUFS and applied gains. Legacy
   * diagnostic under L00: the incident passed this whole-track gate while
   * measuring -6.5 LU locally, so it no longer establishes verification
   * on its own (kept for containment and reporting). */
  plannedLevelStepLu: number | null;
  /** Measured level step across the overlap from the rendered master. */
  levelStepLu: number | null;
  /** L00 loudness-continuity verdict for `levelStepLu`: pass requires the
   * measured endpoint step within the 2 LU budget. "review" (2-3 LU) and
   * "unmeasured" (missing/invalid measurement) both block automatic
   * verification; "fail" (> 3 LU) is a severe discontinuity. */
  levelStepStatus: "pass" | "review" | "fail" | "unmeasured";
  /** Null on pass; otherwise the budget breach or process-failure reason. */
  levelStepReason: string | null;
  /** L03/L05: the PREDICTED endpoint step frozen into the plan's
   * resolved-join contract (null when the contract carried no profile).
   * Comparing predicted and measured explicitly is the predicted-vs-
   * measured reconciliation the incident handoff asked for. */
  predictedEndpointStepLu: number | null;
  /** predicted minus measured; null when either side is unknown. A
   * large positive/negative delta means source-only arithmetic and the
   * rendered blend disagree (EQ, crossfade summation, stretch). */
  predictedMinusMeasuredLu: number | null;
  /** L05: the full curve-based verdict this join's status came from —
   * endpoint anchors, overlap trajectory and incoming body, or null
   * when no verdict was computed. */
  levelCheckDetail: OutputJoinLevelCheck | null;
  lowOverlapSec: number | null;
  outgoingRate: number;
  incomingRate: number;
  downbeatOffsetMs: number | null;
  alignmentPeriodMs: number | null;
  alignmentMode: "bar" | "beat" | "phrase" | null;
  onsetLockBeats: number | null;
  windowInSilence: boolean;
  overlapAtMs: number | null;
};

export type RenderCheckResult = {
  renderJobId: string;
  outputPath: string;
  durationMs: number;
  plannedDurationMs: number | null;
  durationErrorMs: number | null;
  durationStatus: "pass" | "warning" | "fail" | "unmeasured";
  interiorSilence: Array<{ startMs: number; endMs: number; durationMs: number }>;
  joins: RenderCheckJoin[];
  failures: string[];
  warnings: string[];
  ok: boolean;
  /** L00: identity of the loudness measurement policy behind
   * `levelStepStatus` — recorded independently from the renderer version
   * so verdict provenance survives renderer bumps and a policy change
   * invalidates cached verdicts on its own. */
  measurementPolicy: string;
  /** L00 loudness-continuity gate summary: thresholds in force and the
   * joins whose measured level step blocks automatic verification. */
  levelCheck: {
    policy: string;
    aimLu: number;
    verifyBudgetLu: number;
    severeLu: number;
    blockedJoinOrders: number[];
  };
  /** L05: provenance of this check's loudness verdict — "cache" when the
   * persisted verdict for these exact bytes under this policy was
   * reused, "measured" when freshly computed. Independent from the
   * render job's completion status. */
  verification: {
    source: "cache" | "measured";
    outputChecksumSha256: string | null;
    policy: string;
    checkedAt: string | null;
  };
  /** R6 scope statement: the deck verifier decodes the CATALOG SOURCE FILES
   * behind each deck (kick-band onsets against the stored grids). It does
   * not inspect the renderer's Rubber Band output, join-only rate regions,
   * or the final blend — those stay with the mixed-decode scan and
   * listening approval. Findings are advisory. */
  audioVerification: {
    mode: "off" | "fast" | "full";
    scope: "source-decks";
    probedJoins: number[];
    /** S9: attempted (eligible, decode started) vs successfully measured
     * (verdict reached) — sparse evidence abstains and stays visible as
     * the difference between the two. */
    attemptedJoins: number[];
    measuredJoins: number[];
  };
};

export type PreparedSegment = MixSegment & {
  trackId: string;
  entryId: string;
  fingerprint: string;
  artist: string | null;
  title: string;
  timelineStartMs: number;
  playbackRate: number;
  overlapToNextMs: number | null;
  transitionId: string | null;
  requestedTransitionType: TransitionType | null;
  analysisVersion: string | null;
  bpmConfidence: number | null;
  downbeatTimesMs: number[];
  analysisBpm: number | null;
  targetBpm: number | null;
  downbeatOffsetMs: number | null;
  alignmentPeriodMs: number | null;
  alignmentMode: "bar" | "beat" | "phrase" | null;
  onsetLockBeats: number | null;
  downbeatConfidence: number | null;
  mixParams: Partial<MixPresetParams> | null;
  mixOutMs: number | null;
  mixInMs: number | null;
  exitKind: string | null;
  incomingDropMs: number | null;
  beatTimesMs: number[];
  camelotKey: string | null;
  audioEndMs: number | null;
  tailEnergy: number | null;
  headEnergy: number | null;
  recipeVersion: number | null;
};

type RenderSettings = {
  loudnessTargetLufs: number;
  truePeakCeilingDb: number;
  sampleRateHz: number;
  workerLimit: number;
  previewWindowMs: number;
  edgeFadeMs: number;
  ffmpegPath: string;
  ffprobePath: string;
  rubberbandCliPath: string | null;
};

function settingsFrom(config: AppConfig, rubberbandCliPath: string | null): RenderSettings {
  return {
    loudnessTargetLufs: config.loudnessTargetLufs ?? DEFAULT_LOUDNESS_TARGET_LUFS,
    truePeakCeilingDb: config.truePeakCeilingDb ?? DEFAULT_TRUE_PEAK_CEILING_DB,
    sampleRateHz: config.renderSampleRateHz ?? DEFAULT_RENDER_SAMPLE_RATE_HZ,
    workerLimit: config.renderWorkerLimit ?? DEFAULT_RENDER_WORKER_LIMIT,
    previewWindowMs: config.previewWindowMs ?? DEFAULT_PREVIEW_WINDOW_MS,
    edgeFadeMs: config.renderEdgeFadeMs ?? DEFAULT_RENDER_EDGE_FADE_MS,
    ffmpegPath: config.ffmpegPath ?? "ffmpeg",
    ffprobePath: config.ffprobePath ?? "ffprobe",
    rubberbandCliPath,
  };
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: string }).name === "AbortError")
  );
}

function toPublicJob(job: StoredRenderJob): RenderJob {
  const { cacheKey: _c, manifest: _m, params: _p, ...rest } = job;
  return rest;
}

function freezeRenderSettings(settings: RenderSettings): FrozenRenderSettings {
  return {
    sampleRateHz: settings.sampleRateHz,
    edgeFadeMs: settings.edgeFadeMs,
    previewWindowMs: settings.previewWindowMs,
    loudnessTargetLufs: settings.loudnessTargetLufs,
    truePeakCeilingDb: settings.truePeakCeilingDb,
    rendererVersion: RENDERER_VERSION,
    audioEngineId: AUDIO_ENGINE_ID,
    rubberbandAvailable: Boolean(settings.rubberbandCliPath),
    rubberbandCliPath: settings.rubberbandCliPath,
    rubberbandSha256: hashRubberbandCli(settings.rubberbandCliPath),
  };
}

async function freezeRenderRequest(
  plan: SetPlanV1,
  analyses: AnalysisRepository,
  tracks: {
    findById(id: string): {
      fileFingerprint: string | null;
      filePath: string | null;
      musicalKey: string | null;
      camelotKey: string | null;
      keySource: KeySource | null;
      bpm: number | null;
      bpmSource: BpmSource | null;
      energy: number | null;
    } | null;
  },
  settings: RenderSettings,
  sourceHashForTrack: (trackId: string) => Promise<string | null>,
): Promise<FrozenRenderRequest> {
  const clone = structuredClone(plan);
  const evidence: FrozenRenderRequest["evidence"] = {};
  for (const entry of clone.entries) {
    const track = tracks.findById(entry.trackId);
    const snapshot = snapshotTrackEvidence(
      analyses,
      entry.trackId,
      track?.fileFingerprint ?? null,
      track ?? null,
    );
    if ("present" in snapshot) {
      // Strong render-input identity, computed once at freeze time (F4a):
      // the head/tail fingerprint cannot see same-size interior edits, so a
      // queued render must be verified against full content bytes.
      const contentHash = await sourceHashForTrack(entry.trackId);
      if (contentHash != null) {
        snapshot.sourceContentSha256 = contentHash;
      }
    }
    evidence[entry.trackId] = snapshot;
  }
  return {
    planContentHash: sha256Json(clone),
    plan: clone,
    evidence,
    settings: freezeRenderSettings(settings),
  };
}

function previewCacheIdentity(
  request: FrozenRenderRequest,
  extras: {
    windowMs: number;
    template: string;
    barCount: number | null;
    transitionId: string;
  },
): string {
  return sha256Json({ kind: "preview" as const, request, ...extras });
}

/** R14: identity of ONE comparison context — the frozen request (evidence,
 * source hashes, settings) plus the join and listening window, WITHOUT the
 * variant-specific treatment. Every variant preview rendered from the same
 * shared request reports this same identity, so artifacts and blockers are
 * attributable to one common context. */
export function comparisonContextIdentity(
  request: FrozenRenderRequest,
  extras: { transitionId: string; windowMs: number | null },
): string {
  return sha256Json({ kind: "comparison-context" as const, request, ...extras });
}

export class RenderCoordinator {
  canRun: () => boolean = () => true;
  /** R12: the current worker-owner claim token, or null when this runtime
   * does not hold ownership. Claims stamp it; completion writes are fenced
   * against it so a deposed owner cannot overwrite takeover recovery. */
  ownerToken: () => string | null = () => null;
  private readonly active = new Set<Promise<void>>();
  /**
   * Full-content SHA-256 per source file, cached by path+size+mtime+cheap
   * fingerprint (F4a). Same-process re-freezes and execution checks reuse
   * it; a different process re-hashes once. Bounded to keep long-lived
   * servers from growing without limit.
   */
  private readonly sourceHashCache = new Map<string, string>();
  /** Revalidate queued full jobs against the actual plan before decoding sources. */
  validateFullPlan?: (
    plan: SetPlanV1,
    options?: {
      allowOverlongDuration?: boolean;
      evidence?: FrozenRenderRequest["evidence"];
    },
  ) => void;
  private running = 0;
  private stopped = false;
  private binaries: FfmpegBinaries | null | undefined;
  private readonly aborts = new Map<string, AbortController>();
  private readonly settings: RenderSettings;

  constructor(
    private readonly config: AppConfig,
    private readonly tracks: TrackRepository,
    private readonly plans: SetPlanRepository,
    private readonly jobs: RenderJobRepository,
    private readonly analyses: AnalysisRepository,
    private readonly runner: ProcessRunner,
    private readonly logger: Logger,
    rubberbandCliPath: string | null = null,
  ) {
    this.settings = settingsFrom(config, rubberbandCliPath);
  }

  recoverInterrupted(): number {
    return this.jobs.failRunningAsInterrupted();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const controller of this.aborts.values()) {
      controller.abort();
    }
    await Promise.all(this.active);
  }

  kick(): void {
    for (const [id, controller] of this.aborts) {
      if (this.jobs.findById(id)?.status === "cancelled") controller.abort();
    }
    this.pump();
  }

  refreshNativeDependencies = false;

  resetDependencyCache(): void {
    this.binaries = undefined;
    if (this.refreshNativeDependencies)
      this.settings.rubberbandCliPath = resolveRubberbandCli(this.config.rubberbandPath);
  }

  async detect(): Promise<FfmpegBinaries | null> {
    if (this.binaries !== undefined) {
      return this.binaries;
    }
    this.binaries = await detectFfmpeg(this.runner, {
      ffmpegPath: this.settings.ffmpegPath,
      ffprobePath: this.settings.ffprobePath,
    });
    return this.binaries;
  }

  async renderCuePreview(input: {
    filePath: string;
    startMs: number;
    endMs: number;
    relPath: string;
  }): Promise<{ outputRelpath: string }> {
    const binaries = requireFfmpeg(await this.detect());
    await mkdir(this.config.outputRoot, { recursive: true });
    const absOut = path.resolve(this.config.outputRoot, input.relPath);
    await mkdir(path.dirname(absOut), { recursive: true });
    await renderMix(this.runner, binaries, {
      segments: [
        {
          filePath: input.filePath,
          sourceStartMs: input.startMs,
          sourceEndMs: input.endMs,
          gainDb: 0,
          playbackRate: 1,
        },
      ],
      overlapMs: [],
      outputPath: absOut,
      sampleRateHz: this.settings.sampleRateHz,
      truePeakCeilingDb: this.settings.truePeakCeilingDb,
      loudnessTargetLufs: this.settings.loudnessTargetLufs,
      edgeFadeMs: 20,
      postProcess: false,
      rubberbandCliPath: this.settings.rubberbandCliPath,
    });
    return { outputRelpath: input.relPath.split(path.sep).join("/") };
  }

  async validatePlan(
    setPlanId: string,
    options: { allowLowConfidence?: boolean; allowExcessiveTempo?: boolean } = {},
  ): Promise<ValidateSetPlanResult> {
    const stored = this.requirePlan(setPlanId);
    const tracksById = new Map(this.tracks.listAll().map((track) => [track.id, track]));
    const effectiveEnergyByTrackId = new Map<string, number>();
    for (const track of tracksById.values()) {
      const energy = effectiveEnergy(
        track,
        this.analyses.findByTrackId(track.id)?.descriptors ?? null,
      );
      if (energy != null) {
        effectiveEnergyByTrackId.set(track.id, energy);
      }
    }
    const structural = validateSetPlan(stored.plan, tracksById, {
      audioEndMsByTrackId: this.audioEndMsByTrackId(),
      firstDropStartMsByTrackId: this.firstDropStartMsByTrackId(),
      effectiveEnergyByTrackId,
      keyConfidenceByTrackId: new Map(
        [...tracksById.values()].map((track) => [
          track.id,
          resolveCanonicalKeyConfidence(track, this.analyses.findKeyAnalysis(track.id)),
        ]),
      ),
    });
    const renderReadiness = await this.assessReadiness(stored.plan, tracksById, options);
    return { ...structural, renderReadiness };
  }

  async startFullRender(input: {
    setPlanId: string;
    workflowJobId?: string;
    shouldEnqueue?: () => boolean;
    edgeFadeMs?: number;
    allowLowConfidence?: boolean;
    allowExcessiveTempo?: boolean;
    allowGridResidual?: boolean;
    allowOverlongDuration?: boolean;
    deferListenPublish?: boolean;
  }): Promise<{ job: RenderJob; warnings: string[] }> {
    const stored = this.requirePlan(input.setPlanId);
    const validation = await this.validatePlan(input.setPlanId, {
      allowLowConfidence: input.allowLowConfidence,
      allowExcessiveTempo: input.allowExcessiveTempo,
    });
    if (!validation.valid) {
      throw new DomainError(
        "INVALID_SET_PLAN",
        validation.errors.map((issue) => issue.message).join("; "),
        { details: { errors: validation.errors } },
      );
    }
    const binaries = requireFfmpeg(await this.detect());
    if (planHasAlignedTransition(stored.plan)) {
      requireAlignedFfmpeg(binaries);
    }
    if (!validation.renderReadiness?.ready) {
      throw new DomainError(
        "INVALID_SET_PLAN",
        validation.renderReadiness?.issues.map((issue) => issue.message).join("; ") ??
          "Plan is not ready to render",
        { details: { issues: validation.renderReadiness?.issues } },
      );
    }
    const warnings = [
      ...validation.warnings.map((issue) => issue.message),
      ...validation.renderReadiness.issues.map((issue) => issue.message),
    ];
    if (input.shouldEnqueue && !input.shouldEnqueue())
      throw new DomainError("RENDER_FAILED", "Workflow cancelled before render enqueue.");
    const job = this.jobs.insertQueued({
      id: input.workflowJobId ?? crypto.randomUUID(),
      kind: "full",
      setPlanId: stored.plan.id,
      warnings,
      params: {
        edgeFadeMs: input.edgeFadeMs ?? this.settings.edgeFadeMs,
        allowLowConfidence: input.allowLowConfidence,
        allowExcessiveTempo: input.allowExcessiveTempo,
        allowGridResidual: input.allowGridResidual,
        allowOverlongDuration: input.allowOverlongDuration,
        ...(input.deferListenPublish ? { deferListenPublish: true } : {}),
        request: await freezeRenderRequest(
          stored.plan,
          this.analyses,
          this.tracks,
          this.settings,
          (trackId) => this.sourceHashForTrack(trackId),
        ),
      },
    });
    this.kick();
    return { job: toPublicJob(job), warnings };
  }

  /** Freeze the render request for a plan once (R14): callers rendering
   * several variants of the same join share this single comparison context —
   * same evidence, source hashes, and settings — instead of freezing (and
   * re-hashing every source file) per variant. Hashes are read FRESH (S8):
   * the queue-time cache cannot distinguish a preserved-timestamp interior
   * edit, and a stale shared request would both mis-key the preview cache
   * and enqueue against identity it never verified. A hashing failure fails
   * the comparison with the domain error — no weakened "legacy" request is
   * ever constructed for new work. */
  async freezeRequest(setPlanId: string): Promise<FrozenRenderRequest> {
    const stored = this.requirePlan(setPlanId);
    return freezeRenderRequest(stored.plan, this.analyses, this.tracks, this.settings, (trackId) =>
      this.sourceHashForTrack(trackId, { fresh: true }),
    );
  }

  async startPreview(input: {
    setPlanId: string;
    transitionId: string;
    windowMs?: number;
    template?: "crossfade" | "phrase_mix" | "bass_swap";
    barCount?: 8 | 16 | 32;
    allowLowConfidence?: boolean;
    /** Shared frozen request from freezeRequest(setPlanId); see R14. */
    request?: FrozenRenderRequest;
  }): Promise<{ job: RenderJob; warnings: string[] }> {
    const stored = this.requirePlan(input.setPlanId);
    const pair = findTransitionPair(stored.plan, input.transitionId);
    if (!pair) {
      throw new DomainError(
        "INVALID_SET_PLAN",
        `No transition ${input.transitionId} on this set plan`,
      );
    }
    const validation = await this.validatePlan(input.setPlanId, {
      allowLowConfidence: input.allowLowConfidence,
    });
    const binaries = requireFfmpeg(await this.detect());
    const effectiveType = input.template ?? pair.outgoing.transitionToNext?.type ?? "crossfade";
    if (effectiveType === "phrase_mix" || effectiveType === "bass_swap") {
      requireAlignedFfmpeg(binaries);
      this.assertPairAligned(
        pair.outgoing.trackId,
        pair.incoming.trackId,
        input.allowLowConfidence === true,
      );
    }
    const blocking = validation.renderReadiness?.issues.filter(
      (issue) => issue.trackId === pair.outgoing.trackId || issue.trackId === pair.incoming.trackId,
    );
    const fatal = blocking?.filter(
      (issue) =>
        issue.code === "AUDIO_FILE_UNAVAILABLE" ||
        issue.code === "FINGERPRINT_MISMATCH" ||
        issue.code === "INVALID_TRIM",
    );
    if (fatal && fatal.length > 0) {
      throw new DomainError(
        "AUDIO_FILE_UNAVAILABLE",
        fatal.map((issue) => issue.message).join("; "),
      );
    }
    const windowMs = input.windowMs ?? this.settings.previewWindowMs;
    // R14: a caller may supply ONE frozen request so a set of related
    // previews (variant comparison) shares a single comparison-context
    // identity instead of re-freezing — and re-hashing every source file —
    // per variant. The supplied request must be for this plan; it is the
    // caller's responsibility to freeze via freezeRequest(setPlanId).
    // S8: when freezing HERE, previews read FRESH full content hashes —
    // the queue-time hash cache is keyed by size/mtime/head-tail and a
    // preserved-timestamp interior edit produces a stale frozen request
    // whose cache key still matches the OLD artifact: a cache hit returns
    // audio for bytes that no longer exist without ever reaching the
    // execution hash check. Fresh hashes change the key when content
    // changes, so stale hits cannot happen.
    const request =
      input.request ??
      (await freezeRenderRequest(
        stored.plan,
        this.analyses,
        this.tracks,
        this.settings,
        (trackId) => this.sourceHashForTrack(trackId, { fresh: true }),
      ));
    const cacheKey = previewCacheIdentity(request, {
      windowMs,
      template: input.template ?? pair.outgoing.transitionToNext?.type ?? "crossfade",
      barCount: input.barCount ?? null,
      transitionId: input.transitionId,
    });
    const cached = this.jobs.findSucceededByCacheKey(cacheKey);
    if (cached?.outputRootRelativePath) {
      const abs = path.resolve(this.config.outputRoot, cached.outputRootRelativePath);
      try {
        await access(abs, constants.F_OK);
        const cloned = this.jobs.insertSucceededCache({
          id: crypto.randomUUID(),
          kind: "preview",
          setPlanId: stored.plan.id,
          transitionId: input.transitionId,
          cacheKey,
          source: cached,
        });
        return { job: toPublicJob(cloned), warnings: cloned.warnings };
      } catch {
        this.logger.warn({ cacheKey }, "Cached preview file missing; re-rendering");
      }
    }
    const job = this.jobs.insertQueued({
      id: crypto.randomUUID(),
      kind: "preview",
      setPlanId: stored.plan.id,
      transitionId: input.transitionId,
      cacheKey,
      warnings: validation.warnings.map((issue) => issue.message),
      params: {
        windowMs,
        template: input.template,
        barCount: input.barCount,
        allowLowConfidence: input.allowLowConfidence,
        request,
      },
    });
    this.kick();
    return { job: toPublicJob(job), warnings: job.warnings };
  }

  private async sourceHashForTrack(
    trackId: string,
    options?: { fresh?: boolean },
  ): Promise<string | null> {
    const track = this.tracks.findById(trackId);
    if (!track?.filePath) {
      return null;
    }
    const resolved = path.resolve(track.filePath);
    const readFullHash = async (): Promise<string> => {
      try {
        return await sha256File(resolved);
      } catch (error) {
        // R8: a NEW request that requires a full-content hash must surface
        // read/hashing failures instead of silently freezing the weaker
        // legacy identity. Null stays reserved for rows without a file path,
        // which structural validation rejects elsewhere. This cache is
        // queue-time only; execution verifies by reading the bytes (see
        // verifySourceContentHash) because this cache key cannot distinguish
        // a same-size interior edit that preserves mtime.
        throw new DomainError(
          "AUDIO_FILE_UNAVAILABLE",
          `${track.title} could not be read to freeze render-input identity`,
          { details: { trackId: track.id, filePath: resolved }, cause: error },
        );
      }
    };
    if (options?.fresh === true) {
      // S8: preview freeze path — bypass the weak-keyed cache entirely.
      return readFullHash();
    }
    try {
      const info = await stat(resolved);
      const fingerprint = await fingerprintFile(resolved, {
        size: info.size,
        mtimeMs: info.mtimeMs,
      });
      const key = `${resolved}|${info.size}|${info.mtimeMs}|${fingerprint}`;
      const cached = this.sourceHashCache.get(key);
      if (cached != null) {
        return cached;
      }
      const hash = await readFullHash();
      if (this.sourceHashCache.size > 1_000) {
        this.sourceHashCache.clear();
      }
      this.sourceHashCache.set(key, hash);
      return hash;
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      // Non-DomainError failures here are stat/fingerprint issues on the
      // cache path; fall through to a direct read so caching problems do
      // not fabricate identity errors.
      return readFullHash();
    }
  }

  /**
   * R8 execution verification: hash the bytes as they are right now, never
   * the queue-time cache. The decoder reads these exact bytes immediately
   * after this check, so they — not a cached fingerprint keyed by
   * path/size/mtime/head-tail — are the authoritative identity.
   */
  private async verifySourceContentHash(track: Track, resolved: string): Promise<string> {
    try {
      return await sha256File(resolved);
    } catch (error) {
      throw new DomainError(
        "AUDIO_FILE_UNAVAILABLE",
        `${track.title} could not be read for render content verification`,
        { details: { trackId: track.id, filePath: resolved }, cause: error },
      );
    }
  }

  getStatus(renderJobId: string): RenderJob {
    return toPublicJob(this.jobs.require(renderJobId));
  }

  getManifest(renderJobId: string): RenderManifestV1 {
    const job = this.jobs.require(renderJobId);
    if (job.status !== "succeeded" || !job.manifest) {
      throw new DomainError(
        job.status === "running" || job.status === "queued" ? "RENDER_FAILED" : "RENDER_FAILED",
        "Render manifest is available after the job succeeds. Poll get_render_status.",
        { retryable: job.status === "queued" || job.status === "running" },
      );
    }
    return job.manifest;
  }

  /**
   * L05: atomically promote a job-staged listen copy (`renders/{jobId}.listen.flac`)
   * to the friendly plan-name path ONLY after checkRender verifies the mix.
   * No-op (returns existing path) when the job did not defer listen publication.
   */
  async promoteVerifiedListen(renderJobId: string): Promise<string | null> {
    const job = this.jobs.findById(renderJobId);
    if (!job || job.status !== "succeeded" || !job.manifest?.listenRootRelativePath) {
      return job?.manifest?.listenRootRelativePath ?? null;
    }
    if (!job.params.deferListenPublish) {
      return job.manifest.listenRootRelativePath;
    }
    const plan = job.params.request?.plan ?? this.plans.findById(job.setPlanId)?.plan;
    if (!plan) {
      return job.manifest.listenRootRelativePath;
    }
    const friendlyRel = listenRenderRelPath(plan.name, job.id).split(path.sep).join("/");
    if (job.manifest.listenRootRelativePath === friendlyRel) {
      return friendlyRel;
    }
    const root = path.resolve(this.config.outputRoot);
    const stagedAbs = path.resolve(root, job.manifest.listenRootRelativePath);
    const friendlyAbs = path.resolve(root, friendlyRel);
    if (!isPathInsideRoot(stagedAbs, root) || !isPathInsideRoot(friendlyAbs, root)) {
      return job.manifest.listenRootRelativePath;
    }
    await mkdir(path.dirname(friendlyAbs), { recursive: true });
    await rename(stagedAbs, friendlyAbs);
    const updatedManifest: RenderManifestV1 = {
      ...job.manifest,
      listenRootRelativePath: friendlyRel,
    };
    this.jobs.updateManifest(job.id, updatedManifest);
    return friendlyRel;
  }

  async checkRender(
    renderJobId: string,
    abortSignal?: AbortSignal,
    options?: { audioVerification?: "off" | "fast" | "full" },
  ): Promise<RenderCheckResult> {
    const runner: ProcessRunner = {
      run: (request) =>
        this.runner.run({ ...request, abortSignal, timeoutMs: request.timeoutMs ?? 180_000 }),
    };
    const job = this.getStatus(renderJobId);
    if (job.status !== "succeeded" || !job.outputRootRelativePath) {
      throw new DomainError(
        "RENDER_FAILED",
        `Render ${renderJobId} is ${job.status}; check needs a succeeded job`,
      );
    }
    const manifest = this.getManifest(renderJobId);
    const storedJob = this.jobs.findById(renderJobId);
    const allowGridResidual = storedJob?.params?.allowGridResidual === true;
    const outputPath = path.resolve(this.config.outputRoot, job.outputRootRelativePath);
    const binaries = requireFfmpeg(await this.detect());
    const silenceRun = await runner.run({
      executable: binaries.ffmpegPath,
      args: [
        "-nostdin",
        "-hide_banner",
        "-i",
        outputPath,
        "-af",
        "silencedetect=noise=-50dB:d=1",
        "-f",
        "null",
        "-",
      ],
    });
    const spans = parseSilenceSpans(`${silenceRun.stderr}\n${silenceRun.stdout}`);
    const silenceMeasured = silenceRun.exitCode === 0;
    const durationMs = manifest.outputDurationMs;
    const interiorSilence = silenceMeasured
      ? spans
          .filter(
            (span) => span.startMs > 500 && span.endMs !== null && span.endMs < durationMs - 500,
          )
          .map((span) => ({
            startMs: span.startMs,
            endMs: span.endMs as number,
            durationMs: (span.endMs as number) - span.startMs,
          }))
      : [];
    const last = manifest.tracks.at(-1);
    const plannedDurationMs = last
      ? plannedMixDurationMs(
          manifest.tracks,
          analyzerVersionLessThan(manifest.rendererVersion, "6.10.0") ? "all" : "overlap",
          manifest.rateRegionsVersion,
        )
      : null;
    const duration = evaluateDurationError(durationMs, plannedDurationMs, manifest.kind);
    // L05: verification is computed from ONE continuous loudness pass
    // over the master (or reused from the persisted verdict when the
    // bytes and the measurement policy are unchanged). The cached
    // verdict is keyed by render id + output checksum + policy identity;
    // a changed file or policy invalidates it — a succeeded job never
    // implies musical verification by itself.
    const outputBytesHash = await sha256File(outputPath).catch(() => null);
    const manifestChecksum = manifest.outputChecksumSha256 ?? null;
    const checksumMismatch =
      manifestChecksum != null && outputBytesHash != null && manifestChecksum !== outputBytesHash;
    const cachedVerification = this.jobs.getVerification(renderJobId);
    const cachedJoins = (
      cachedVerification != null &&
      outputBytesHash != null &&
      cachedVerification.outputChecksum === outputBytesHash &&
      cachedVerification.policy === LOUDNESS_MEASUREMENT_POLICY_ID &&
      !checksumMismatch
        ? (cachedVerification.verdict as { joins?: Array<OutputJoinLevelCheck | null> } | null)
        : null
    )?.joins;
    const verificationReusable =
      cachedJoins != null && cachedJoins.length === Math.max(0, manifest.tracks.length - 1);
    let outputCurve: Awaited<ReturnType<typeof measureOutputLoudnessCurve>> = null;
    if (!verificationReusable) {
      outputCurve = await measureOutputLoudnessCurve(runner, binaries, outputPath, abortSignal);
    }
    const levelChecks: Array<OutputJoinLevelCheck | null> = [];
    const joins: RenderCheckJoin[] = [];
    for (let i = 0; i < manifest.tracks.length - 1; i += 1) {
      const outgoing = manifest.tracks[i]!;
      const incoming = manifest.tracks[i + 1]!;
      const outTrack = this.tracks.findById(outgoing.trackId);
      const inTrack = this.tracks.findById(incoming.trackId);
      const evidence = manifest.joinEvidence?.find(
        (item) =>
          item.outgoingTrackId === outgoing.trackId && item.incomingTrackId === incoming.trackId,
      );
      const audioEnd = evidence?.outgoingAudioEndMs ?? null;
      const overlap = outgoing.overlapToNextMs ?? 0;
      const windowInSilence = audioEnd !== null && outgoing.sourceEndMs > audioEnd + 250;
      // Join i's alignment lives on the outgoing manifest track (same convention
      // as mixOutMs/mixInMs/barCount): toManifestTrack stores it there via the
      // next segment. Reading the incoming track would attribute join i+1.
      const alignmentMode =
        outgoing.alignmentMode === "bar" ||
        outgoing.alignmentMode === "beat" ||
        outgoing.alignmentMode === "phrase"
          ? outgoing.alignmentMode
          : null;
      const prevOverlap = i > 0 ? (manifest.tracks[i - 1]!.overlapToNextMs ?? 0) : 0;
      const outgoingPlayable = analyzerVersionLessThan(manifest.rendererVersion, "6.10.0")
        ? (outgoing.sourceEndMs - outgoing.sourceStartMs) /
          (outgoing.playbackRate > 0 ? outgoing.playbackRate : 1)
        : playableOutputMs(
            {
              sourceStartMs: outgoing.sourceStartMs,
              sourceEndMs: outgoing.sourceEndMs,
              playbackRate: outgoing.playbackRate,
              overlapToNextMs: outgoing.overlapToNextMs,
            },
            prevOverlap,
            manifest.rateRegionsVersion,
          );
      const overlapAtMs =
        overlap > 0 ? Math.round(outgoing.timelineStartMs + outgoingPlayable - overlap) : null;
      // L00: every ordinary handover gets an endpoint level measurement —
      // blending joins across their overlap, sequential (zero-overlap)
      // joins across their cut point. `overlapAtMs` above stays null for
      // sequential joins (its existing consumers treat it as an overlap
      // position), so the measurement boundary is computed separately.
      const joinBoundaryMs = Math.round(outgoing.timelineStartMs + outgoingPlayable - overlap);
      // L05: the next join's overlap start caps this join's incoming
      // body window (never cross a neighboring join).
      const nextOverlapMs = incoming.overlapToNextMs ?? 0;
      const nextJoinOverlapStartMs =
        i + 1 < manifest.tracks.length - 1
          ? Math.round(
              incoming.timelineStartMs +
                playableOutputMs(
                  {
                    sourceStartMs: incoming.sourceStartMs,
                    sourceEndMs: incoming.sourceEndMs,
                    playbackRate: incoming.playbackRate,
                    overlapToNextMs: incoming.overlapToNextMs,
                  },
                  overlap,
                  manifest.rateRegionsVersion,
                ) -
                nextOverlapMs,
            )
          : null;
      const prevJoinOverlapEndMs =
        i > 0 ? Math.round(outgoing.timelineStartMs + prevOverlap) : null;
      const inferredOutputBpm =
        alignmentMode === "bar" &&
        outgoing.alignmentPeriodMs != null &&
        outgoing.alignmentPeriodMs > 0
          ? (4 * 60_000) / outgoing.alignmentPeriodMs
          : outTrack?.bpm != null && outTrack.bpm > 0
            ? outTrack.bpm * (outgoing.playbackRate > 0 ? outgoing.playbackRate : 1)
            : null;
      // L05 curve verdict: cached per join when the whole verdict was
      // reusable, else evaluated from the single continuous master pass.
      const levelCheck =
        (verificationReusable ? (cachedJoins?.[i] ?? null) : null) ??
        (outputCurve != null
          ? evaluateJoinOutputLoudness(outputCurve, {
              overlapStartMs: joinBoundaryMs,
              overlapMs: overlap,
              barMs: outputBarMs({
                overlapMs: overlap,
                barCount: outgoing.barCount ?? null,
                bpm: inferredOutputBpm,
                playbackRate: outgoing.playbackRate,
              }),
              durationMs,
              prevJoinOverlapEndMs,
              nextJoinOverlapStartMs,
            })
          : null);
      levelChecks.push(levelCheck);
      const outOverlapStart =
        outgoing.sourceEndMs - outputToSourceMs(overlap, outgoing.playbackRate);
      // Manifest coordinates are PLACED coordinates: the renderer bakes the
      // downbeat alignment into the stored windows before the manifest is
      // written (incoming start when feasible, outgoing end otherwise). The
      // recorded downbeatOffsetMs is provenance of that transform — applying
      // it again double-counts it and reads a phantom lag of
      // wrapDelta(offset, beatPeriod) on aligned joins with nonzero offsets.
      // See placedIncomingOverlapStartMs for the full contract.
      const inOverlapStart = placedIncomingOverlapStartMs(
        incoming.sourceStartMs,
        outgoing.downbeatOffsetMs,
      );
      const storedGrid = storedGridFromEvidence(
        evidence,
        outOverlapStart,
        inOverlapStart,
        outgoing.playbackRate,
        incoming.playbackRate,
        outgoing.downbeatOffsetMs,
        outgoing.alignmentPeriodMs ?? null,
        outgoing.onsetLockBeats ?? null,
      );
      const tailEnergy = evidence?.outgoingTailEnergy ?? 0;
      const headEnergy = evidence?.incomingHeadEnergy ?? 0;
      const lowOverlapSec =
        overlap > 0 && tailEnergy >= 0.25 && headEnergy >= 0.15
          ? Number((overlap / 1000).toFixed(2))
          : overlap > 0
            ? 0
            : null;
      const frozenPlanEntry = storedJob?.params?.request?.plan.entries.find(
        (entry) => entry.id === outgoing.entryId,
      );
      const predictedResidualMs =
        typeof frozenPlanEntry?.transitionToNext?.parameters?.predictedResidualMs === "number"
          ? frozenPlanEntry.transitionToNext.parameters.predictedResidualMs
          : null;
      const predictorDisagreement =
        predictedResidualMs != null &&
        storedGrid.residualMs != null &&
        Math.abs(predictedResidualMs - storedGrid.residualMs) > 5
          ? `predictor-disagreement: predicted ${predictedResidualMs} ms vs measured ${storedGrid.residualMs} ms`
          : null;
      const levelStepLu = levelCheck?.endpointStepLu ?? null;
      joins.push({
        order: i,
        outgoingTitle: outTrack?.title ?? outgoing.trackId,
        incomingTitle: inTrack?.title ?? incoming.trackId,
        template: outgoing.transitionTemplate,
        barCount: outgoing.barCount ?? null,
        phraseShape: outgoing.phraseShape ?? null,
        exitKind: outgoing.exitKind ?? null,
        mixOutMs: outgoing.mixOutMs ?? null,
        mixInMs: outgoing.mixInMs ?? null,
        incomingDropMs: outgoing.incomingDropMs ?? evidence?.incomingDropMs ?? null,
        outgoingLufs: outgoing.outgoingLufs ?? null,
        incomingLufs: outgoing.incomingLufs ?? null,
        outgoingGainDb: outgoing.gainDb,
        incomingGainDb: incoming.gainDb,
        camelotDistance:
          evidence != null
            ? joinCamelotDistance(evidence.outgoingCamelotKey, evidence.incomingCamelotKey)
            : (outgoing.camelotDistance ?? null),
        residualMs: storedGrid.residualMs,
        storedGridResidualMs: storedGrid.residualMs,
        predictedResidualMs,
        predictorDisagreement,
        residualKind: storedGrid.kind,
        evidenceSource: storedGrid.source,
        audioStatus: "unmeasured",
        // R6: the initial reason is null; the post-probe reconciliation
        // below fills every still-unmeasured join with an accurate reason
        // for its actual state (off / not applicable / skipped) instead of
        // the stale "not implemented" default from before the probe existed.
        audioUnmeasuredReason: null,
        audioFindings: [],
        // S9: filled by the source-deck probe when one is attempted.
        sourceDeckProbe: null,
        plannedLevelStepLu: plannedLevelStepLu(
          outgoing.outgoingLufs ?? null,
          outgoing.incomingLufs ?? null,
          outgoing.gainDb,
          incoming.gainDb,
        ),
        levelStepLu,
        levelStepStatus: levelCheck?.status ?? "unmeasured",
        levelStepReason:
          levelCheck == null
            ? "level step unmeasured: no loudness verdict was computed for this join (process failure); review required, never an automatic pass"
            : levelCheck.reasons.length > 0
              ? levelCheck.reasons.join("; ")
              : null,
        levelCheckDetail: levelCheck ?? null,
        predictedEndpointStepLu: outgoing.predictedLoudness?.predictedEndpointStepLu ?? null,
        predictedMinusMeasuredLu:
          (outgoing.predictedLoudness?.predictedEndpointStepLu ?? null) != null &&
          levelStepLu != null
            ? Number(
                (
                  (outgoing.predictedLoudness!.predictedEndpointStepLu as number) - levelStepLu
                ).toFixed(2),
              )
            : null,
        lowOverlapSec,
        outgoingRate: outgoing.playbackRate,
        incomingRate: incoming.playbackRate,
        downbeatOffsetMs: outgoing.downbeatOffsetMs,
        alignmentPeriodMs: outgoing.alignmentPeriodMs ?? null,
        alignmentMode,
        onsetLockBeats: outgoing.onsetLockBeats ?? null,
        windowInSilence,
        overlapAtMs,
      });
    }
    // Phase 4: for joins with high stored-grid residuals, decode a window
    // from the master around the overlap midpoint and measure mix quality.
    // This is NOT independent beat verification: a single mixed waveform
    // cannot attribute a transient to a deck, so alignment stays
    // "unmeasured" and an inconclusive scan can never clear the
    // stored-grid failure below. Measured quality findings (stutter,
    // clipping, holes, discontinuities) are reported alongside it.
    if (!allowGridResidual) {
      for (const join of joins) {
        if (
          join.audioStatus !== "unmeasured" ||
          join.storedGridResidualMs == null ||
          Math.abs(join.storedGridResidualMs) <= RENDER_CHECK_RESIDUAL_FAIL_MS
        ) {
          continue;
        }
        if (join.overlapAtMs == null || join.overlapAtMs <= 0) {
          join.audioUnmeasuredReason = "audio scan skipped: overlap position unavailable";
          continue;
        }
        const joinOverlapMs = manifest.tracks[join.order]?.overlapToNextMs ?? 0;
        const windowMs = 8_000;
        // Center the window on the overlap midpoint so long overlaps are not
        // read from their opening seconds only.
        const midpointMs = join.overlapAtMs + joinOverlapMs / 2;
        const startSec =
          Math.max(0, Math.min(Math.max(0, durationMs - windowMs), midpointMs - windowMs / 2)) /
          1000;
        // Unique per invocation: concurrent checks of the same render must
        // not collide on one deterministic filename (F10).
        const tempPcm = `${outputPath}.phase4-${join.order}-${crypto.randomUUID().slice(0, 8)}.pcm`;
        try {
          const pcmRun = await runner.run({
            executable: binaries.ffmpegPath,
            args: [
              "-nostdin",
              "-hide_banner",
              "-y",
              "-i",
              outputPath,
              "-ss",
              startSec.toFixed(3),
              "-t",
              (windowMs / 1000).toFixed(3),
              "-f",
              "f32le",
              "-ac",
              "1",
              "-ar",
              "22050",
              tempPcm,
            ],
          });
          if (pcmRun.exitCode !== 0) {
            join.audioUnmeasuredReason = `audio decode failed (exit ${pcmRun.exitCode})`;
            continue;
          }
          const pcmBuffer = await readFile(tempPcm);
          const samples = new Float32Array(pcmBuffer.length / 4);
          for (let i = 0; i < samples.length; i += 1) {
            samples[i] = pcmBuffer.readFloatLE(i * 4);
          }
          if (samples.length < 22_050) {
            join.audioUnmeasuredReason = "decoded audio window below 1 s";
            continue;
          }
          const diag = diagnoseRenderedMix({
            sampleRate: 22_050,
            mixPcm: samples,
            overlapMs: Math.max(windowMs, joinOverlapMs),
          });
          join.audioUnmeasuredReason = diag.alignment.reason;
          join.audioFindings = diag.quality.reasons;
        } catch (error) {
          join.audioUnmeasuredReason = `audio scan failed: ${
            error instanceof Error ? error.message : String(error)
          }`;
        } finally {
          await unlink(tempPcm).catch(() => undefined);
        }
      }
    }
    // Independent deck alignment (batch 7, F2 step 2) — extracted to
    // render/deck-probe.ts. Findings stay ADVISORY: reported on the join
    // rows only, never in the top-level warnings list that gates first-mix
    // workflows; a measured result never clears the geometric residual.
    const audioMode = options?.audioVerification ?? "fast";
    const deckProbe = await runSourceDeckProbes({
      joins,
      manifest,
      outputPath,
      audioMode,
      runner,
      binaries,
      trackById: (trackId) => this.tracks.findById(trackId) ?? undefined,
      frozenEvidence: this.jobs.require(renderJobId).params.request?.evidence ?? null,
    });
    const deckProbed = deckProbe.probed;
    // The stored-grid residual stands unless the user overrides it. An
    // inconclusive audio scan is absence of evidence and must not act as
    // proof of corrected alignment; the deck verifier is advisory until its
    // false-positive rate is measured on the labeled corpus, so only a
    // calibrated future promotion may let a measured pass clear a geometric
    // failure.
    const residualFail =
      !allowGridResidual &&
      joins.some(
        (join) =>
          (join.template === "phrase_mix" || join.template === "bass_swap") &&
          join.evidenceSource === "frozen-manifest" &&
          join.storedGridResidualMs != null &&
          Math.abs(join.storedGridResidualMs) > RENDER_CHECK_RESIDUAL_FAIL_MS,
      );
    const levelFail = joins.some((join) => {
      const matched = join.plannedLevelStepLu;
      if (matched != null) {
        return Math.abs(matched) > RENDER_CHECK_LEVEL_STEP_FAIL_LU;
      }
      return false;
    });
    // L00: the MEASURED endpoint level step gates verification. The legacy
    // planned (whole-track) gate above stays as a diagnostic/containment,
    // but the reported incident measured -6.5 LU while its planned
    // arithmetic read exactly -5.0 LU — inside the old gate. Severe joins
    // (> 3 LU) fail; review-band (2-3 LU) and unmeasured joins block
    // automatic verification the same way: an unknown is never a pass.
    const levelSevereJoins = joins.filter((join) => join.levelStepStatus === "fail");
    const levelReviewJoins = joins.filter(
      (join) => join.levelStepStatus === "review" || join.levelStepStatus === "unmeasured",
    );
    const levelCheckBlockedOrders = [...levelSevereJoins, ...levelReviewJoins]
      .map((join) => join.order)
      .sort((a, b) => a - b);
    // L05: persist the verdict separately from job completion, keyed by
    // the measured output checksum and the policy identity. Repeated
    // checks of unchanged bytes reuse it without re-measuring; a changed
    // file or policy invalidates it.
    let verificationCheckedAt: string | null = null;
    if (!verificationReusable && outputBytesHash != null) {
      verificationCheckedAt = new Date().toISOString();
      this.jobs.saveVerification({
        renderJobId,
        outputChecksum: outputBytesHash,
        policy: LOUDNESS_MEASUREMENT_POLICY_ID,
        checkedAt: verificationCheckedAt,
        verdict: {
          measurementPolicy: LOUDNESS_MEASUREMENT_POLICY_ID,
          checkedAt: verificationCheckedAt,
          joins: levelChecks,
        },
      });
    } else if (verificationReusable) {
      verificationCheckedAt = cachedVerification!.checkedAt;
    }
    const failures = [
      ...interiorSilence.map((span) => `interior silence ${span.startMs}-${span.endMs}`),
      ...joins
        .filter((join) => join.windowInSilence)
        .map((join) => `join ${join.order} window in silence`),
      ...(residualFail ? ["stored-grid residual above 40 ms"] : []),
      ...(levelFail ? [`planned LUFS step above ${RENDER_CHECK_LEVEL_STEP_FAIL_LU} LU`] : []),
      ...levelSevereJoins.map((join) => `join ${join.order} ${join.levelStepReason}`),
      ...levelReviewJoins.map((join) => `join ${join.order} ${join.levelStepReason}`),
      ...(duration.status === "fail" ? [`output/plan duration error ${duration.errorMs} ms`] : []),
    ];
    const warningList = [
      ...(duration.status === "warning"
        ? [`output/plan duration error ${duration.errorMs} ms (preview)`]
        : []),
      ...(!silenceMeasured
        ? [`interior silence unmeasured (ffmpeg exit ${silenceRun.exitCode})`]
        : []),
      ...(checksumMismatch
        ? [
            `output file bytes differ from the render manifest checksum; the level verdict describes the CURRENT bytes, not the published render`,
          ]
        : []),
      ...(!verificationReusable && outputCurve == null && joins.length > 0
        ? [`output loudness curve unmeasured: the meter pass produced no frames`]
        : []),
      ...joins
        .filter((join) => join.evidenceSource === "missing")
        .map((join) => `join ${join.order} stored-grid unmeasured (no frozen evidence)`),
      ...joins
        .filter((join) => join.audioUnmeasuredReason != null && !deckProbed.has(join.order))
        .map(
          (join) =>
            `join ${join.order} source-deck audio unmeasured: ${join.audioUnmeasuredReason}`,
        ),
      // Deck-probe advisories (review/fail/unmeasured) intentionally stay on
      // the join rows only: uncalibrated verdicts must not gate first-mix
      // workflows or vary with the local ffmpeg build.
      ...joins
        .filter(
          (join) =>
            join.audioFindings.length > 0 &&
            join.audioStatus === "unmeasured" &&
            !deckProbed.has(join.order),
        )
        .map((join) => `join ${join.order} audio quality: ${join.audioFindings.join("; ")}`),
    ];
    return {
      renderJobId,
      outputPath,
      durationMs,
      plannedDurationMs,
      durationErrorMs: duration.errorMs,
      durationStatus: duration.status,
      interiorSilence,
      joins,
      failures,
      warnings: warningList,
      measurementPolicy: LOUDNESS_MEASUREMENT_POLICY_ID,
      levelCheck: {
        policy: LOUDNESS_MEASUREMENT_POLICY_ID,
        aimLu: LOUDNESS_STEP_AIM_LU,
        verifyBudgetLu: LOUDNESS_STEP_VERIFY_BUDGET_LU,
        severeLu: LOUDNESS_STEP_SEVERE_LU,
        blockedJoinOrders: levelCheckBlockedOrders,
      },
      /** L05: provenance of this check's loudness verdict — reused from
       * the persisted verification when the output bytes and policy are
       * unchanged, freshly measured otherwise. Independent from the
       * render job's own completion status. */
      verification: {
        source: verificationReusable ? ("cache" as const) : ("measured" as const),
        outputChecksumSha256: outputBytesHash,
        policy: LOUDNESS_MEASUREMENT_POLICY_ID,
        checkedAt: verificationCheckedAt,
      },
      ok:
        interiorSilence.length === 0 &&
        joins.every((join) => !join.windowInSilence) &&
        !residualFail &&
        !levelFail &&
        levelCheckBlockedOrders.length === 0 &&
        duration.status !== "fail",
      audioVerification: {
        mode: audioMode,
        scope: "source-decks" as const,
        probedJoins: [...deckProbed].sort((a, b) => a - b),
        attemptedJoins: [...deckProbe.attempted].sort((a, b) => a - b),
        measuredJoins: [...deckProbe.measured].sort((a, b) => a - b),
      },
    };
  }

  list(limit?: number, cursor?: string, setPlanId?: string, status?: RenderJobStatus) {
    const page = this.jobs.list({ limit, cursor, setPlanId, status });
    return { jobs: page.jobs.map(toPublicJob), nextCursor: page.nextCursor };
  }

  cancel(
    renderJobId: string,
    confirm: true,
  ): { cancelled: boolean; renderJobId: string; status: RenderJob["status"] } {
    if (confirm !== true) {
      throw new DomainError("RENDER_FAILED", "cancel_render_job requires confirm=true");
    }
    const job = this.jobs.require(renderJobId);
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
      return { cancelled: false, renderJobId: job.id, status: job.status };
    }
    this.aborts.get(job.id)?.abort();
    const updated = this.jobs.markCancelled(job.id);
    return { cancelled: true, renderJobId: updated.id, status: updated.status };
  }

  async waitForJob(renderJobId: string, timeoutMs = 120_000): Promise<RenderJob> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const job = this.getStatus(renderJobId);
      if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
        return job;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new DomainError("RENDER_FAILED", "Timed out waiting for render job", { retryable: true });
  }

  private pump(): void {
    if (this.stopped || !this.canRun()) {
      return;
    }
    const token = this.ownerToken();
    while (this.running < this.settings.workerLimit && !this.stopped) {
      const claimed = this.jobs.claimNextQueued(token);
      if (!claimed) {
        return;
      }
      this.running += 1;
      const task = this.execute(claimed)
        .catch((error: unknown) => {
          this.logger.error({ err: error, jobId: claimed.id }, "Render job crashed");
        })
        .finally(() => {
          this.active.delete(task);
          this.running -= 1;
          this.aborts.delete(claimed.id);
          this.pump();
        });
      this.active.add(task);
    }
  }

  private async execute(job: StoredRenderJob): Promise<void> {
    const controller = new AbortController();
    this.aborts.set(job.id, controller);
    // Q01: when set, this job is rendering a preview under its own staging
    // path; it is renamed into the shared cache entry only by the guarded
    // publication, and never survives its job on failure.
    let previewStagedAbs: string | null = null;
    try {
      const current = this.jobs.findById(job.id);
      if (!current || current.status === "cancelled") {
        return;
      }
      const binaries = requireFfmpeg(await this.detect());
      const stored = this.requirePlan(job.setPlanId);
      const request = job.params.request;
      const plan = request?.plan ?? stored.plan;
      const frozenSettings = request?.settings;
      if (job.kind === "full") {
        this.validateFullPlan?.(plan, {
          allowOverlongDuration: job.params.allowOverlongDuration,
          evidence: request?.evidence,
        });
      }
      const tracksById = new Map(this.tracks.listAll().map((track) => [track.id, track]));
      const warnings: string[] = [...job.warnings];
      let segments: PreparedSegment[];
      let overlaps: number[];
      let relPath: string;
      let edgeFadeMs =
        job.params.edgeFadeMs ?? frozenSettings?.edgeFadeMs ?? this.settings.edgeFadeMs;
      const analysisOf = (trackId: string) => this.resolvedAnalysis(trackId, request);

      if (job.kind === "preview") {
        if (!job.transitionId) {
          throw new DomainError("INVALID_SET_PLAN", "Preview job is missing transitionId");
        }
        const pair = findTransitionPair(plan, job.transitionId);
        if (!pair) {
          throw new DomainError("INVALID_SET_PLAN", "Preview transition is no longer on the plan");
        }
        const windowMs =
          job.params.windowMs ?? frozenSettings?.previewWindowMs ?? this.settings.previewWindowMs;
        const sliced = slicePreview(pair, windowMs, resolvePlanRateRegionsVersion(plan).version);
        const outgoingTrack = this.requireTrack(pair.outgoing.trackId, tracksById);
        const incomingTrack = this.requireTrack(pair.incoming.trackId, tracksById);
        const outgoingSeg = await this.hydrateSegment(
          pair.outgoing,
          outgoingTrack,
          sliced.outgoing,
          0,
          request,
        );
        const incomingSeg = await this.hydrateSegment(
          pair.incoming,
          incomingTrack,
          sliced.incoming,
          // Q03/Q08: the piecewise join anchor from slicePreview - NOT the
          // whole-window (sliced source / rate) formula, which misplaces
          // the incoming deck by bodySource x (1/rate - 1) under version 2.
          sliced.incomingTimelineStartMs,
          request,
        );
        outgoingSeg.overlapToNextMs = sliced.overlapMs;
        incomingSeg.overlapToNextMs = null;
        incomingSeg.transitionId = null;
        incomingSeg.requestedTransitionType = null;
        segments = [outgoingSeg, incomingSeg];
        overlaps = [sliced.overlapMs];
        relPath = path.join(
          "cache",
          "previews",
          `${job.cacheKey ?? job.id}${DEFAULT_RENDER_OUTPUT_EXTENSION}`,
        );
        edgeFadeMs = 0;
      } else {
        const prepared: PreparedSegment[] = [];
        for (const entry of plan.entries) {
          const track = this.requireTrack(entry.trackId, tracksById);
          prepared.push(
            await this.hydrateSegment(
              entry,
              track,
              {
                sourceStartMs: entry.sourceStartMs,
                sourceEndMs: entry.sourceEndMs,
                gainDb: entry.gainDb,
              },
              entry.timelineStartMs,
              request,
            ),
          );
        }
        segments = prepared;
        overlaps = plan.entries
          .slice(0, -1)
          .map((entry) => entry.transitionToNext?.durationMs ?? 0);
        relPath = path.join("renders", `${job.id}${DEFAULT_RENDER_OUTPUT_EXTENSION}`);
      }

      for (const segment of segments) {
        try {
          assertPlaybackRate(segment.playbackRate, {
            allowExcessive: job.params.allowExcessiveTempo === true,
          });
        } catch (error) {
          throw isDomainError(error)
            ? error
            : new DomainError("PLAYBACK_RATE_OUT_OF_RANGE", String(error));
        }
      }

      const mixTypes: MixTransitionSpec[] = overlaps.map((_, index) => {
        const outgoing = segments[index];
        const incoming = segments[index + 1];
        const overlap = overlaps[index] ?? 0;
        const type =
          job.kind === "preview"
            ? (job.params.template ?? outgoing?.requestedTransitionType)
            : outgoing?.requestedTransitionType;
        let params = outgoing?.mixParams;
        if (type === "phrase_mix" && outgoing && incoming && overlap > 0) {
          const outAnalysis = analysisOf(outgoing.trackId);
          const inAnalysis = analysisOf(incoming.trackId);
          const outMs = outgoing.sourceEndMs - outputToSourceMs(overlap, outgoing.playbackRate);
          const shape = resolveRenderPhraseShape(
            params?.phraseShape,
            outgoing.exitKind,
            sectionAtMs(outAnalysis?.sections ?? [], outMs),
            sectionAtMs(inAnalysis?.sections ?? [], incoming.sourceStartMs),
          );
          params = { ...params, phraseShape: shape };
          if (shape === "sequential") {
            warnings.push(
              `Sequential drum hand-over on ${outgoing.title} → ${incoming.title} (${sequentialHandoffLabel(params.sequentialHandoff)}).`,
            );
          }
        }
        return toMixSpec(type, job.params.barCount, params);
      });
      if (mixTypes.some((item) => item.type !== "crossfade")) {
        requireAlignedFfmpeg(binaries);
      }

      for (let i = 0; i < overlaps.length; i += 1) {
        const outgoing = segments[i];
        const incoming = segments[i + 1];
        const overlap = overlaps[i] ?? 0;
        if (!outgoing || !incoming || overlap <= 0) {
          continue;
        }
        if (mixTypes[i]?.type === "crossfade") {
          continue;
        }
        // Resolved plans own source windows. Re-analysis at render time must not move their events.
        const recipe = plan.entries.find(
          (entry) => entry.id === outgoing.entryId,
        )?.transitionToNext;
        const outOverlapStart =
          outgoing.sourceEndMs - outputToSourceMs(overlap, outgoing.playbackRate);
        const outAnalysis = analysisOf(outgoing.trackId);
        const inAnalysis = analysisOf(incoming.trackId);
        const outDrop = outAnalysis?.sections.find((section) => section.type === "drop");
        const inDrop = inAnalysis?.sections.find((section) => section.type === "drop");
        const phraseReady =
          outDrop?.startBar != null &&
          inDrop?.startBar != null &&
          outDrop.startBar % 8 === 0 &&
          inDrop.startBar % 8 === 0;
        const aligned = planAlignmentOffsetMs({
          outgoingDownbeatsMs: outgoing.downbeatTimesMs,
          incomingDownbeatsMs: incoming.downbeatTimesMs,
          outgoingOverlapStartMs: outOverlapStart,
          incomingOverlapStartMs: incoming.sourceStartMs,
          bpm: outgoing.analysisBpm ?? incoming.analysisBpm,
          outgoingRate: outgoing.playbackRate,
          incomingRate: incoming.playbackRate,
          targetBpm:
            typeof outgoing.targetBpm === "number"
              ? outgoing.targetBpm
              : (outgoing.analysisBpm ?? incoming.analysisBpm),
          outgoingDownbeatConfidence: outgoing.downbeatConfidence,
          incomingDownbeatConfidence: incoming.downbeatConfidence,
          outgoingPhraseOriginMs: phraseReady ? outDrop.startMs : null,
          incomingPhraseOriginMs: phraseReady ? inDrop.startMs : null,
        });
        incoming.downbeatOffsetMs =
          paramNumber(recipe?.parameters, "downbeatOffsetMs") ?? aligned.offsetMs;
        incoming.alignmentPeriodMs =
          paramNumber(recipe?.parameters, "alignmentPeriodMs") ?? aligned.periodMs;
        incoming.alignmentMode =
          recipe?.parameters.alignmentMode === "bar" ||
          recipe?.parameters.alignmentMode === "beat" ||
          recipe?.parameters.alignmentMode === "phrase"
            ? recipe.parameters.alignmentMode
            : aligned.mode;
        incoming.onsetLockBeats =
          typeof recipe?.parameters.onsetLockBeats === "number"
            ? recipe.parameters.onsetLockBeats
            : null;
        // Q03 slice 3: the stamped resolved-join contract is the ONLY
        // alignment-validity authority. recipeVersion is retired as a
        // semantic flag (migration 027 upgraded stored plans); a join
        // without a contract re-aligns here.
        if (recipe?.parameters.resolvedJoin != null) {
          continue;
        }
        const applied = applyAlignmentOffset({
          incomingStartMs: incoming.sourceStartMs,
          incomingEndMs: incoming.sourceEndMs,
          outgoingEndMs: outgoing.sourceEndMs,
          offsetMs: aligned.offsetMs,
          periodMs: aligned.periodMs,
          incomingRate: incoming.playbackRate,
          outgoingRate: outgoing.playbackRate,
          overlapMs: overlap,
        });
        incoming.downbeatOffsetMs = applied.appliedOffsetMs;
        incoming.sourceStartMs = applied.incomingStartMs;
        outgoing.sourceEndMs = applied.outgoingEndMs;
        if (applied.movedOutgoingEnd && applied.overlapMs != null) {
          overlaps[i] = Math.round(applied.overlapMs);
          outgoing.overlapToNextMs = overlaps[i]!;
        }
      }

      await mkdir(this.config.outputRoot, { recursive: true });
      const finalAbsOut = path.resolve(this.config.outputRoot, relPath);
      if (!isPathInsideRoot(finalAbsOut, path.resolve(this.config.outputRoot))) {
        throw new DomainError("PATH_OUTSIDE_LIBRARY_ROOT", "Refusing to write outside outputRoot");
      }
      // Q01 (12 October roadmap): previews render under a JOB-OWNED staging
      // path so concurrent jobs sharing a cache key cannot collide on the
      // shared artifact or on the render intermediates (partial output,
      // filter script, CLI stretch temps all derive from outputPath). The
      // cache entry itself is created only by the claim-guarded publication
      // before markSucceeded. Full renders already write a job-unique path.
      let renderOut = finalAbsOut;
      if (job.kind === "preview") {
        renderOut = path.join(
          path.dirname(finalAbsOut),
          "staging",
          `${job.id}${path.extname(finalAbsOut)}`,
        );
        await mkdir(path.dirname(renderOut), { recursive: true });
        previewStagedAbs = renderOut;
      }
      this.jobs.updateProgress(job.id, 0.02, "mixing");
      const timing = resolvePlanRateRegionsVersion(plan);
      if (timing.unknownVersions.length > 0) {
        warnings.push(
          `Unknown rateRegionsVersion ${timing.unknownVersions.join(", ")} on plan ${plan.id}`,
        );
      }
      const rubberbandCliPath =
        frozenSettings?.rubberbandCliPath !== undefined
          ? frozenSettings.rubberbandCliPath
          : this.settings.rubberbandCliPath;
      assertFrozenAudioIdentity(frozenSettings, rubberbandCliPath);
      let rateRegionsVersion = timing.version === 2 ? (2 as const) : undefined;
      if (rateRegionsVersion === 2 && !rubberbandCliPath) {
        warnings.push("Join-only timing v2 needs Rubber Band R3; using overlap-only stretch.");
        rateRegionsVersion = undefined;
      }
      const mixTitle =
        job.kind === "preview" && segments.length >= 2
          ? `${trackCredit(segments[0]!.artist, segments[0]!.title)} → ${trackCredit(segments[1]!.artist, segments[1]!.title)}`
          : plan.name;
      const mix = await renderMix(this.runner, binaries, {
        segments,
        overlapMs: overlaps,
        transitions: mixTypes,
        outputPath: renderOut,
        sampleRateHz: frozenSettings?.sampleRateHz ?? this.settings.sampleRateHz,
        truePeakCeilingDb: frozenSettings?.truePeakCeilingDb ?? this.settings.truePeakCeilingDb,
        loudnessTargetLufs: frozenSettings?.loudnessTargetLufs ?? this.settings.loudnessTargetLufs,
        edgeFadeMs,
        isolatePrefix: false,
        fidelityMode: job.kind === "full",
        rubberbandCliPath,
        rateRegionsVersion,
        abortSignal: controller.signal,
        onProgress: (fraction) => {
          this.jobs.updateProgress(job.id, Math.min(0.95, 0.05 + fraction * 0.9), "mixing");
        },
        outputMetadata: mixTagsFromTracklist({
          title: mixTitle,
          album: plan.name,
          date: plan.createdAt.slice(0, 4),
          encodedBy: `dnb-crate ${RENDERER_VERSION}`,
          tracks: segments.map((segment) => ({
            artist: segment.artist,
            title: segment.title,
            startMs: segment.timelineStartMs,
          })),
        }),
      });
      warnings.push(...mix.warnings);
      const checksum = mix.checksumSha256 || (await sha256File(renderOut));
      const posixRel = relPath.split(path.sep).join("/");
      const automation = collectAutomation(segments, mixTypes, rateRegionsVersion);
      const manifest: RenderManifestV1 = {
        rateRegionsVersion,
        schemaVersion: 1,
        rendererVersion: RENDERER_VERSION,
        applicationVersion: APP_VERSION,
        renderJobId: job.id,
        setPlanId: job.setPlanId,
        setPlanContentHash: request?.planContentHash ?? sha256Json(plan),
        kind: job.kind,
        outputFormat: DEFAULT_RENDER_OUTPUT_FORMAT,
        outputSampleRateHz:
          mix.sampleRateHz || frozenSettings?.sampleRateHz || this.settings.sampleRateHz,
        outputChannels: mix.channels || DEFAULT_RENDER_CHANNELS,
        outputDurationMs: mix.durationMs,
        outputChecksumSha256: checksum,
        integratedLufs: mix.integratedLufs,
        truePeakDb: mix.truePeakDb,
        loudnessTargetLufs: frozenSettings?.loudnessTargetLufs ?? this.settings.loudnessTargetLufs,
        truePeakCeilingDb: frozenSettings?.truePeakCeilingDb ?? this.settings.truePeakCeilingDb,
        ffmpegVersion: binaries.ffmpegVersion,
        ffprobeVersion: binaries.ffprobeVersion,
        rubberbandCliPath,
        rubberbandSha256: frozenSettings?.rubberbandSha256 ?? hashRubberbandCli(rubberbandCliPath),
        audioEngineId: frozenSettings?.audioEngineId ?? AUDIO_ENGINE_ID,
        staticGainDb: mix.staticGainDb,
        limiterApplied: mix.limiterApplied,
        stretchEngine: mix.stretchEngine,
        stretchEngines: mix.stretchEngines,
        invocation: mix.invocation,
        tracks: segments.map((segment, index) => {
          const params =
            job.kind === "preview" && (job.params.template != null || job.params.barCount != null)
              ? undefined
              : plan.entries.find((entry) => entry.id === segment.entryId)?.transitionToNext
                  ?.parameters;
          // L03: the frozen predicted profile rides the manifest row so
          // checks never fetch live catalog measurements for an old
          // render (predicted vs measured comparison, L05).
          const predictedLoudness =
            params != null &&
            typeof params === "object" &&
            params.resolvedJoin != null &&
            typeof params.resolvedJoin === "object"
              ? (((params.resolvedJoin as { loudness?: unknown }).loudness as
                  RenderManifestTrack["predictedLoudness"] | undefined) ?? null)
              : null;
          return {
            ...toManifestTrack(
              segment,
              mixTypes[index],
              segments[index + 1],
              this.tracks.findById(segment.trackId),
              this.tracks.findById(segments[index + 1]?.trackId ?? ""),
              analysisOf(segment.trackId),
              analysisOf(segments[index + 1]?.trackId ?? ""),
            ),
            ...(predictedLoudness != null ? { predictedLoudness } : {}),
            ...(typeof params?.appliedRecipeId === "string"
              ? { appliedRecipeId: params.appliedRecipeId }
              : {}),
            ...(typeof params?.appliedRecipeFingerprint === "string"
              ? { appliedRecipeFingerprint: params.appliedRecipeFingerprint }
              : {}),
            ...(typeof params?.recipeReuseMode === "string"
              ? { recipeReuseMode: params.recipeReuseMode }
              : {}),
          };
        }),
        joinEvidence: segments.slice(0, -1).map((outgoing, index) => {
          const incoming = segments[index + 1]!;
          return freezeJoinEvidence({
            outgoingTrackId: outgoing.trackId,
            incomingTrackId: incoming.trackId,
            outgoingAnalysisVersion: outgoing.analysisVersion,
            incomingAnalysisVersion: incoming.analysisVersion,
            outgoingBeatsMs: outgoing.beatTimesMs,
            incomingBeatsMs: incoming.beatTimesMs,
            outgoingSourceStartMs: outgoing.sourceStartMs,
            outgoingSourceEndMs: outgoing.sourceEndMs,
            incomingSourceStartMs: incoming.sourceStartMs,
            incomingSourceEndMs: incoming.sourceEndMs,
            outgoingCamelotKey: outgoing.camelotKey,
            incomingCamelotKey: incoming.camelotKey,
            outgoingAudioEndMs: outgoing.audioEndMs,
            outgoingTailEnergy: outgoing.tailEnergy,
            incomingHeadEnergy: incoming.headEnergy,
            incomingDropMs: incoming.incomingDropMs,
            recipeVersion: outgoing.recipeVersion,
            intent: outgoing.mixParams?.intent ?? null,
          });
        }),
        automation,
        warnings,
        createdAt: new Date().toISOString(),
      };
      if (job.kind === "full") {
        const planned = planDurationMs(plan.entries);
        const durationFailure = fullRenderDurationFailure(mix.durationMs, planned);
        if (durationFailure) {
          warnings.push(durationFailure);
          manifest.warnings = warnings;
          this.jobs.markFailed(
            job.id,
            { code: "RENDER_FAILED", message: durationFailure, retryable: false },
            { outputRelpath: posixRel, checksum, manifest, warnings },
            this.ownerToken(),
          );
          return;
        }
        if (this.jobs.findById(job.id)?.status !== "cancelled") {
          // S5: the named listen file is SHARED by plan name — a deposed
          // owner publishing here would clobber the winner's artifact even
          // though its terminal-row write is fenced. The claim is verified
          // against the job row BEFORE encoding AND between staging and
          // publishing (inside verifyStaged), so a takeover during the
          // encode itself still cannot publish. The master is job-id-named
          // and harmless; the terminal DB fence remains the second defense.
          const claimToken = this.ownerToken();
          if (!this.jobs.isClaimCurrent(job.id, claimToken)) {
            this.logger.warn(
              { jobId: job.id },
              "Render claim lost to a takeover before listen publication; skipping the shared-name artifact",
            );
            return;
          }
          this.jobs.updateProgress(job.id, 0.96, "listen-encode");
          // L05: when deferListenPublish is requested (mix workflows), write
          // the 16-bit listen FLAC to a job-unique staged path so unverified
          // bytes NEVER overwrite an existing friendly plan-name listen file
          // before checkRender passes.
          const listenRel = job.params.deferListenPublish
            ? path.join("renders", `${job.id}.listen.flac`)
            : listenRenderRelPath(plan.name, job.id);
          const listenAbs = path.resolve(this.config.outputRoot, listenRel);
          if (!isPathInsideRoot(listenAbs, path.resolve(this.config.outputRoot))) {
            warnings.push("Listen path escaped outputRoot; skipped the 16-bit copy.");
            manifest.warnings = warnings;
          } else {
            // Dither-compensation retry (2026-10 CI diagnosis of the
            // intermittent first-mix failure): a 16-bit dithered listen can
            // measure a true peak slightly over the ceiling when the master
            // legitimately sits at it (observed -0.90 dBTP vs -1.00 ceiling).
            // Re-encode once with a bounded attenuation applied BEFORE the
            // dither stage; the retry is measured and gated exactly like the
            // first attempt, so the published copy always satisfies the
            // ceiling. Larger overshoots are real failures and still
            // withhold. Nothing about the check is weakened.
            const ceilingDb = frozenSettings?.truePeakCeilingDb ?? this.settings.truePeakCeilingDb;
            class ListenOverPeak extends Error {
              constructor(readonly overshootDb: number) {
                super(`Listen-copy true peak exceeds ceiling by ${overshootDb.toFixed(2)} dB`);
              }
            }
            const encodeListenWithVerification = async (gainDb?: number) => {
              await encodeListenFlac(
                this.runner,
                binaries,
                finalAbsOut,
                listenAbs,
                controller.signal,
                async (stagedPath) => {
                  // S5/T3 publication-boundary fence: verifyStaged runs
                  // BETWEEN staging and publishing. The claim is checked
                  // BEFORE the awaits (takeover during the encode) and AGAIN
                  // AFTER measurement/hashing (takeover during verification)
                  // — the second check sits immediately before publication,
                  // so the shared-name artifact cannot be replaced by a
                  // deposed owner that lost the race mid-measurement.
                  const requireClaim = (when: string) => {
                    if (!this.jobs.isClaimCurrent(job.id, claimToken)) {
                      throw new DomainError(
                        "RENDER_FAILED",
                        `Render claim lost to a takeover ${when} listen publication; staged copy discarded`,
                        { retryable: true, details: { jobId: job.id } },
                      );
                    }
                  };
                  requireClaim("during");
                  const measured = await measureLoudness(
                    this.runner,
                    binaries,
                    stagedPath,
                    controller.signal,
                  );
                  manifest.listenChecksumSha256 = await sha256File(stagedPath);
                  manifest.listenIntegratedLufs = measured.integratedLufs;
                  manifest.listenTruePeakDb = measured.truePeakDb;
                  requireClaim("after");
                  const failure = listenCopyFailureReason(measured, ceilingDb);
                  if (failure) {
                    const overshoot =
                      measured.truePeakDb != null ? measured.truePeakDb - ceilingDb : null;
                    if (
                      overshoot != null &&
                      overshoot > 0 &&
                      overshoot <= LISTEN_DITHER_COMPENSATION_MAX_DB
                    ) {
                      throw new ListenOverPeak(overshoot);
                    }
                    throw new DomainError("RENDER_FAILED", `Listen copy withheld: ${failure}.`, {
                      retryable: false,
                    });
                  }
                },
                {
                  ...(gainDb != null ? { gainDb } : {}),
                  // T3: the final rename happens inside the job row's write
                  // transaction, claim-verified — a competing owner's
                  // recovery/publish write cannot interleave between the
                  // check and the rename (cross-process, via SQLite's
                  // database file lock).
                  publishGuard: async (stagedPath, replace) => {
                    const published = await this.jobs.publishUnderClaim(
                      job.id,
                      claimToken,
                      async () => {
                        await replace(stagedPath, listenAbs);
                      },
                    );
                    if (!published) {
                      throw new DomainError(
                        "RENDER_FAILED",
                        "Render claim lost to a takeover at listen publication; staged copy discarded",
                        { retryable: true, details: { jobId: job.id } },
                      );
                    }
                  },
                },
              );
            };
            try {
              try {
                await encodeListenWithVerification();
              } catch (error) {
                if (
                  error instanceof ListenOverPeak &&
                  !(controller.signal?.aborted === true) &&
                  this.jobs.findById(job.id)?.status !== "cancelled"
                ) {
                  const compensationDb = -(
                    error.overshootDb + LISTEN_DITHER_COMPENSATION_MARGIN_DB
                  );
                  manifest.listenDitherCompensationDb = Number(compensationDb.toFixed(2));
                  await encodeListenWithVerification(compensationDb);
                } else {
                  throw error;
                }
              }
              manifest.listenRootRelativePath = listenRel.split(path.sep).join("/");
              manifest.listenBitDepth = LISTEN_RENDER_BIT_DEPTH;
            } catch (error) {
              if (isAbortError(error) || this.jobs.findById(job.id)?.status === "cancelled") {
                throw error;
              }
              const message = error instanceof Error ? error.message : String(error);
              warnings.push(`Listen encode failed; 24-bit master is intact. ${message}`);
              manifest.warnings = warnings;
            }
          }
        }
      }
      const still = this.jobs.findById(job.id);
      if (still?.status === "cancelled") {
        return;
      }
      // R12 fencing: a deposed owner must not publish over takeover
      // recovery. Ownership loss is normally detected by the heartbeat
      // before this point; the repository's claimed_by condition fences the
      // narrow race between this check and the write.
      const token = this.ownerToken();
      if (token == null) {
        this.logger.warn(
          { jobId: job.id },
          "Render finished after worker ownership was lost; discarding result",
        );
        return;
      }
      // Q01: preview publication - the job-owned staged artifact becomes
      // the shared cache entry only under the claim guard, so a deposed
      // owner cannot clobber a successor's artifact, and no half-rendered
      // cache file exists before this point.
      if (previewStagedAbs != null) {
        const staged = previewStagedAbs;
        const published = await this.jobs.publishUnderClaim(job.id, token, async () => {
          await mkdir(path.dirname(finalAbsOut), { recursive: true });
          await rename(staged, finalAbsOut);
        });
        if (!published) {
          await unlink(staged).catch(() => undefined);
          throw new DomainError(
            "RENDER_FAILED",
            "Render claim lost to a takeover at preview publication; staged copy discarded",
            { retryable: true, details: { jobId: job.id } },
          );
        }
        previewStagedAbs = null;
      }
      this.jobs.markSucceeded(
        job.id,
        {
          outputRelpath: posixRel,
          checksum,
          manifest,
          warnings,
        },
        token,
      );
    } catch (error) {
      if (this.jobs.findById(job.id)?.status === "cancelled" || isAbortError(error)) {
        if (this.jobs.findById(job.id)?.status !== "cancelled") {
          this.jobs.markCancelled(job.id);
        }
        return;
      }
      const mapped = isDomainError(error)
        ? error
        : new DomainError(
            "RENDER_FAILED",
            error instanceof Error ? error.message : "Render failed",
            {
              retryable: false,
              cause: error,
            },
          );
      this.jobs.markFailed(
        job.id,
        {
          code: mapped.code,
          message: mapped.message,
          retryable: mapped.retryable,
        },
        undefined,
        this.ownerToken(),
      );
    } finally {
      // Q01: a job-owned staged preview never survives its job - on ANY
      // exit (throw, cancellation, deposed-owner early return, or a
      // publication that never happened). Successful publication clears
      // the marker first. Derived intermediates (filter script, partial
      // output) sit next to the staged path and belong to this job alone.
      if (previewStagedAbs != null) {
        const staged = previewStagedAbs;
        previewStagedAbs = null;
        await Promise.allSettled([
          unlink(staged),
          unlink(`${staged}.filter.txt`),
          unlink(`${staged}.partial.wav`),
        ]);
      }
    }
  }

  private audioEndMsByTrackId(): Map<string, number> {
    const map = new Map<string, number>();
    for (const track of this.tracks.listAll()) {
      const end = this.analyses.findByTrackId(track.id)?.descriptors?.audioEndMs;
      if (typeof end === "number") {
        map.set(track.id, end);
      }
    }
    return map;
  }

  private firstDropStartMsByTrackId(): Map<string, number> {
    const map = new Map<string, number>();
    for (const track of this.tracks.listAll()) {
      const drop = analysisForTimeline(
        resolveTrackEvidence(this.analyses, track.id),
      )?.sections?.find((section) => section.type === "drop");
      if (drop && Number.isFinite(drop.startMs)) {
        map.set(track.id, drop.startMs);
      }
    }
    return map;
  }

  private resolvedAnalysis(trackId: string, request?: FrozenRenderRequest) {
    const frozen = request?.evidence[trackId];
    if (isFrozenSnapshot(frozen) && !frozen.present) {
      return null;
    }
    return analysisForTimeline(resolveFrozenEvidence(this.analyses, trackId, frozen));
  }

  private async assessReadiness(
    plan: SetPlanV1,
    tracksById: Map<string, Track>,
    options: { allowLowConfidence?: boolean; allowExcessiveTempo?: boolean } = {},
  ): Promise<RenderReadiness> {
    const issues: ValidationIssue[] = [];
    const binaries = await this.detect();
    const ffmpegAvailable = binaries !== null;
    const ffprobeAvailable = binaries !== null;
    if (!binaries) {
      issues.push({
        code: "FFMPEG_UNAVAILABLE",
        message: "FFmpeg/ffprobe are not available; rendering cannot start.",
      });
    } else if (!ffmpegMixReady(binaries)) {
      issues.push({
        code: "FFMPEG_UNAVAILABLE",
        message: "FFmpeg is missing acrossfade, ebur128, or alimiter.",
      });
    }
    if (planHasAlignedTransition(plan) && !ffmpegAlignedReady(binaries)) {
      issues.push({
        code: "FFMPEG_UNAVAILABLE",
        message:
          "FFmpeg is missing atempo/lowpass/highpass/asplit/amix/afade needed for aligned mixes. Rubber Band is used for stretch when present.",
      });
    }
    // Realpath the roots exactly as the scanner does when it stores track
    // paths: on Windows a configured root can carry an 8.3 short name
    // (C:\Users\RUNNER~1\...) while stored paths are expanded long forms,
    // and a bare path.resolve() would place every track "outside" the
    // roots. Caught by the Windows smoke lane, October 2026.
    const { resolved: resolvedRoots } = await resolveLibraryRoots(this.config.libraryRoots);
    for (const entry of plan.entries) {
      const track = tracksById.get(entry.trackId);
      if (!track) {
        issues.push({
          code: "TRACK_NOT_FOUND",
          message: `Unknown track ${entry.trackId}`,
          entryId: entry.id,
          trackId: entry.trackId,
        });
        continue;
      }
      if (track.fileMissing) {
        issues.push({
          code: "AUDIO_FILE_UNAVAILABLE",
          message: `${track.title} is marked missing from disk`,
          entryId: entry.id,
          trackId: track.id,
        });
        continue;
      }
      try {
        const resolved = path.resolve(track.filePath);
        if (!isPathInsideAnyRoot(resolved, resolvedRoots)) {
          issues.push({
            code: "PATH_OUTSIDE_LIBRARY_ROOT",
            message: `${track.title} is outside the configured library roots`,
            entryId: entry.id,
            trackId: track.id,
          });
          continue;
        }
        const info = await stat(resolved);
        const fingerprint = await fingerprintFile(resolved, {
          size: info.size,
          mtimeMs: info.mtimeMs,
        });
        if (fingerprint !== track.fileFingerprint) {
          issues.push({
            code: "FINGERPRINT_MISMATCH",
            message: `${track.title} changed on disk since the last scan. Re-run scan_library before rendering.`,
            entryId: entry.id,
            trackId: track.id,
          });
        }
        if (entry.sourceEndMs > track.durationMs) {
          issues.push({
            code: "INVALID_TRIM",
            message: `Trim end exceeds catalog duration for ${track.title}`,
            entryId: entry.id,
            trackId: track.id,
          });
        }
        const overlap = entry.transitionToNext?.durationMs ?? 0;
        const entryIndex = plan.entries.indexOf(entry);
        const fromPrev =
          entryIndex > 0 ? (plan.entries[entryIndex - 1]!.transitionToNext?.durationMs ?? 0) : 0;
        const playable = playableOutputMs(
          entry,
          fromPrev,
          resolvePlanRateRegionsVersion(plan).version,
        );
        const audioEnd = this.analyses.findByTrackId(track.id)?.descriptors?.audioEndMs;
        if (typeof audioEnd === "number" && overlap > 0) {
          const overlapSource = outputToSourceMs(overlap, entry.playbackRate);
          const overlapStart = entry.sourceEndMs - overlapSource;
          if (overlapStart > audioEnd) {
            issues.push({
              code: "WINDOW_IN_SILENCE",
              message: `${track.title} overlap sits entirely past audio end ${audioEnd}ms`,
              entryId: entry.id,
              trackId: track.id,
            });
          }
        }
        if (overlap > 0 && playable <= overlap) {
          issues.push({
            code: "INVALID_TRIM",
            message: `${track.title} is shorter than its planned overlap after tempo matching`,
            entryId: entry.id,
            trackId: track.id,
          });
        }
        try {
          assertPlaybackRate(entry.playbackRate, {
            allowExcessive: options.allowExcessiveTempo === true,
          });
        } catch (error) {
          issues.push({
            code: "PLAYBACK_RATE_OUT_OF_RANGE",
            message: error instanceof Error ? error.message : "Playback rate out of range",
            entryId: entry.id,
            trackId: track.id,
          });
        }
        const aligned = isAlignedType(entry.transitionToNext?.type);
        if (aligned && !options.allowLowConfidence) {
          this.pushAlignedIssues(issues, track, entry);
          const next = plan.entries[plan.entries.indexOf(entry) + 1];
          if (next) {
            const incoming = tracksById.get(next.trackId);
            if (incoming) {
              this.pushAlignedIssues(issues, incoming, next);
            }
          }
        }
      } catch {
        issues.push({
          code: "AUDIO_FILE_UNAVAILABLE",
          message: `Cannot read ${track.title} from disk`,
          entryId: entry.id,
          trackId: track.id,
        });
      }
    }
    const blocking = issues.filter((issue) => issue.code !== "FFMPEG_UNAVAILABLE");
    const ffmpegOk =
      ffmpegMixReady(binaries) && (!planHasAlignedTransition(plan) || ffmpegAlignedReady(binaries));
    return {
      ready: ffmpegOk && blocking.length === 0,
      ffmpegAvailable,
      ffprobeAvailable,
      ffmpegVersion: binaries?.ffmpegVersion ?? null,
      ffprobeVersion: binaries?.ffprobeVersion ?? null,
      issues,
    };
  }

  private async hydrateSegment(
    entry: SetPlanEntry,
    track: Track,
    window: { sourceStartMs: number; sourceEndMs: number; gainDb: number },
    timelineStartMs: number,
    request?: FrozenRenderRequest,
  ): Promise<PreparedSegment> {
    const resolved = path.resolve(track.filePath);
    const info = await stat(resolved);
    const fingerprint = await fingerprintFile(resolved, { size: info.size, mtimeMs: info.mtimeMs });
    // F4a execution precondition: the source identity FROZEN in the queued
    // request governs, not the live catalog row. Replacing a file and
    // rescanning makes the live row match again while an older queued plan
    // still froze different bytes; a same-size interior edit is invisible to
    // the head/tail fingerprint and only the full-content hash catches it.
    // Moving (or re-saving) identical bytes keeps the hash and stays
    // supported. Legacy requests frozen before this field fall back to the
    // frozen cheap fingerprint, then to the pre-F4a live-row comparison.
    const frozenEvidence = request?.evidence[track.id];
    const frozen = frozenEvidence && "present" in frozenEvidence ? frozenEvidence : undefined;
    if (typeof frozen?.sourceContentSha256 === "string" && frozen.sourceContentSha256 !== "") {
      // R8: verification reads the actual bytes. The queue-time hash cache
      // is keyed by path+size+mtime+head/tail fingerprint; a same-size
      // interior edit that restores mtime keeps that key identical, so the
      // cached queue-time hash would hide the change from this check.
      const contentHash = await this.verifySourceContentHash(track, resolved);
      if (contentHash !== frozen.sourceContentSha256) {
        throw new DomainError(
          "AUDIO_FILE_UNAVAILABLE",
          `${track.title} changed on disk since this render was queued (content hash differs from the frozen request)`,
          { details: { trackId: track.id } },
        );
      }
    } else if (typeof frozen?.fileFingerprint === "string" && frozen.fileFingerprint !== "") {
      if (fingerprint !== frozen.fileFingerprint) {
        throw new DomainError(
          "AUDIO_FILE_UNAVAILABLE",
          `${track.title} changed on disk since this render was queued (fingerprint differs from the frozen request)`,
          { details: { trackId: track.id } },
        );
      }
    } else if (fingerprint !== track.fileFingerprint) {
      throw new DomainError(
        "AUDIO_FILE_UNAVAILABLE",
        `${track.title} changed on disk since the last scan`,
        { details: { trackId: track.id } },
      );
    }
    const analysis = this.resolvedAnalysis(track.id, request);
    return {
      filePath: resolved,
      sourceStartMs: window.sourceStartMs,
      sourceEndMs: window.sourceEndMs,
      gainDb: window.gainDb,
      playbackRate: entry.playbackRate,
      trackId: track.id,
      entryId: entry.id,
      fingerprint,
      artist: track.artist,
      title: track.title,
      timelineStartMs,
      overlapToNextMs: entry.transitionToNext?.durationMs ?? null,
      transitionId: entry.transitionToNext?.id ?? null,
      requestedTransitionType: entry.transitionToNext?.type ?? null,
      analysisVersion: analysis?.analyzerVersion ?? null,
      bpmConfidence: analysis?.bpmConfidence ?? null,
      downbeatTimesMs: analysis?.downbeatTimesMs ?? [],
      analysisBpm: analysis?.bpm ?? null,
      targetBpm:
        typeof entry.transitionToNext?.parameters.targetBpm === "number"
          ? entry.transitionToNext.parameters.targetBpm
          : null,
      downbeatOffsetMs: 0,
      alignmentPeriodMs: null,
      alignmentMode: null,
      onsetLockBeats: null,
      downbeatConfidence: analysis?.downbeatConfidence ?? null,
      mixParams: mixParamsFromEntry(entry),
      mixOutMs: paramNumber(entry.transitionToNext?.parameters, "mixOutMs"),
      mixInMs: paramNumber(entry.transitionToNext?.parameters, "mixInMs"),
      exitKind: paramString(entry.transitionToNext?.parameters, "exitKind"),
      incomingDropMs: firstDropMs(analysis?.sections),
      beatTimesMs: analysis?.beatTimesMs ?? [],
      camelotKey: track.camelotKey,
      audioEndMs:
        typeof analysis?.descriptors?.audioEndMs === "number"
          ? analysis.descriptors.audioEndMs
          : null,
      tailEnergy: sectionEnergyAt(analysis?.sections, window.sourceEndMs),
      headEnergy: sectionEnergyAt(analysis?.sections, window.sourceStartMs),
      recipeVersion:
        typeof entry.transitionToNext?.parameters.recipeVersion === "number"
          ? entry.transitionToNext.parameters.recipeVersion
          : null,
    };
  }

  private assertPairAligned(outgoingId: string, incomingId: string, allowLow: boolean): void {
    if (allowLow) {
      return;
    }
    for (const trackId of [outgoingId, incomingId]) {
      const analysis = this.analyses.findByTrackId(trackId);
      if (
        !analysis ||
        analysis.gridRejected ||
        (analysis.bpmConfidence ?? 0) < MIN_ANALYSIS_CONFIDENCE
      ) {
        throw new DomainError(
          "LOW_CONFIDENCE_ANALYSIS",
          "Aligned preview needs a validated beat grid. Pass allowLowConfidence to override.",
          { details: { trackId } },
        );
      }
    }
  }

  private pushAlignedIssues(issues: ValidationIssue[], track: Track, entry: SetPlanEntry): void {
    const analysis = this.analyses.findByTrackId(track.id);
    if (
      !analysis ||
      analysis.gridRejected ||
      (analysis.bpmConfidence ?? 0) < MIN_ANALYSIS_CONFIDENCE
    ) {
      issues.push({
        code: "LOW_CONFIDENCE_ANALYSIS",
        message: `${track.title} has no validated beat grid for an aligned mix`,
        entryId: entry.id,
        trackId: track.id,
      });
    }
    const types = new Set(this.tracks.listCuePoints(track.id).map((cue) => cue.type));
    if (!types.has("intro_start") && !types.has("drop") && !types.has("outro_start")) {
      issues.push({
        code: "MISSING_CUE_POINTS",
        message: `${track.title} is missing intro/drop/outro cues required for aligned mixes`,
        entryId: entry.id,
        trackId: track.id,
      });
    }
  }

  private requirePlan(setPlanId: string) {
    const stored = this.plans.findById(setPlanId);
    if (!stored) {
      throw new DomainError("SET_PLAN_NOT_FOUND", `No set plan with id ${setPlanId}`);
    }
    return stored;
  }

  private requireTrack(trackId: string, tracksById: Map<string, Track>): Track {
    const track = tracksById.get(trackId);
    if (!track) {
      throw new DomainError("TRACK_NOT_FOUND", `No track with id ${trackId}`);
    }
    return track;
  }
}

function findTransitionPair(
  plan: SetPlanV1,
  transitionId: string,
): { outgoing: SetPlanEntry; incoming: SetPlanEntry } | null {
  for (let i = 0; i < plan.entries.length - 1; i += 1) {
    const outgoing = plan.entries[i]!;
    if (outgoing.transitionToNext?.id === transitionId) {
      return { outgoing, incoming: plan.entries[i + 1]! };
    }
  }
  return null;
}

/**
 * Q03/Q08 (12 October roadmap): the returned incomingTimelineStartMs is the
 * incoming deck's timeline anchor in the PREVIEW's output timeline - the
 * sliced outgoing's OUTPUT length minus the overlap, computed with the same
 * rate geometry the slice used. Under version 2 that is piecewise (native
 * body + stretched tail); dividing the sliced SOURCE length by the rate is
 * only correct when the rate is 1 and misplaces the incoming deck by
 * bodySource x (1/rate - 1) otherwise.
 */
export function slicePreview(
  pair: { outgoing: SetPlanEntry; incoming: SetPlanEntry },
  windowMs: number,
  rateRegionsVersion: 1 | 2 = 1,
): {
  outgoing: { sourceStartMs: number; sourceEndMs: number; gainDb: number };
  incoming: { sourceStartMs: number; sourceEndMs: number; gainDb: number };
  overlapMs: number;
  incomingTimelineStartMs: number;
} {
  const overlap = Math.max(1, pair.outgoing.transitionToNext?.durationMs ?? 0);
  const target = pair.outgoing.transitionToNext?.parameters.targetBpm;
  const bpm = typeof target === "number" && target > 0 ? target : 174;
  const each = Math.max((windowMs + overlap) / 2, overlap + (32 * 60_000) / bpm);
  const outRate = pair.outgoing.playbackRate > 0 ? pair.outgoing.playbackRate : 1;
  const inRate = pair.incoming.playbackRate > 0 ? pair.incoming.playbackRate : 1;
  const overlapMs = overlap;
  if (rateRegionsVersion === 2) {
    const outRegions = resolveRateRegions(
      pair.outgoing.sourceEndMs - pair.outgoing.sourceStartMs,
      outRate,
      0,
      overlap,
    );
    const inRegions = resolveRateRegions(
      pair.incoming.sourceEndMs - pair.incoming.sourceStartMs,
      inRate,
      overlap,
      0,
    );
    const outPlayable = outRegions.at(-1)!.outputEndMs;
    const inPlayable = inRegions.at(-1)!.outputEndMs;
    const outLen = Math.min(each, outPlayable);
    const inLen = Math.min(each, inPlayable);
    if (outLen < overlap || inLen < overlap) {
      throw new Error("Preview source windows cannot contain the complete transition");
    }
    return {
      outgoing: {
        sourceStartMs:
          pair.outgoing.sourceStartMs + outputPositionToSourceMs(outRegions, outPlayable - outLen),
        sourceEndMs: pair.outgoing.sourceEndMs,
        gainDb: pair.outgoing.gainDb,
      },
      incoming: {
        sourceStartMs: pair.incoming.sourceStartMs,
        sourceEndMs: pair.incoming.sourceStartMs + outputPositionToSourceMs(inRegions, inLen),
        gainDb: pair.incoming.gainDb,
      },
      overlapMs,
      incomingTimelineStartMs: outLen - overlap,
    };
  }
  const outPlayable = (pair.outgoing.sourceEndMs - pair.outgoing.sourceStartMs) / outRate;
  const inPlayable = (pair.incoming.sourceEndMs - pair.incoming.sourceStartMs) / inRate;
  const outLen = Math.min(each, outPlayable);
  const inLen = Math.min(each, inPlayable);
  if (outLen < overlap || inLen < overlap) {
    throw new Error("Preview source windows cannot contain the complete transition");
  }
  return {
    outgoing: {
      sourceStartMs: pair.outgoing.sourceEndMs - outLen * outRate,
      sourceEndMs: pair.outgoing.sourceEndMs,
      gainDb: pair.outgoing.gainDb,
    },
    incoming: {
      sourceStartMs: pair.incoming.sourceStartMs,
      sourceEndMs: pair.incoming.sourceStartMs + inLen * inRate,
      gainDb: pair.incoming.gainDb,
    },
    overlapMs,
    incomingTimelineStartMs: outLen - overlap,
  };
}

function toManifestTrack(
  segment: PreparedSegment,
  mix?: MixTransitionSpec,
  incoming?: PreparedSegment,
  outgoingTrack?: Track | null,
  incomingTrack?: Track | null,
  outgoingAnalysis?: { integratedLufs: number | null } | null,
  incomingAnalysis?: { integratedLufs: number | null } | null,
): RenderManifestTrack {
  const template = mix
    ? mix.type === "phrase_mix"
      ? "phrase_mix"
      : mix.type === "bass_swap"
        ? "bass_swap"
        : "equal_power_crossfade"
    : segment.overlapToNextMs && segment.overlapToNextMs > 0
      ? "equal_power_crossfade"
      : "none";
  return {
    trackId: segment.trackId,
    sourceFingerprint: segment.fingerprint,
    entryId: segment.entryId,
    sourceStartMs: segment.sourceStartMs,
    sourceEndMs: segment.sourceEndMs,
    timelineStartMs: segment.timelineStartMs,
    playbackRate: segment.playbackRate,
    gainDb: segment.gainDb,
    overlapToNextMs: segment.overlapToNextMs,
    transitionId: segment.transitionId,
    transitionTemplate: segment.overlapToNextMs && segment.overlapToNextMs > 0 ? template : "none",
    requestedTransitionType: segment.requestedTransitionType,
    analysisVersion: segment.analysisVersion,
    bpmConfidence: segment.bpmConfidence,
    downbeatOffsetMs: incoming?.downbeatOffsetMs ?? segment.downbeatOffsetMs,
    alignmentPeriodMs: incoming?.alignmentPeriodMs ?? segment.alignmentPeriodMs,
    alignmentMode: incoming?.alignmentMode ?? segment.alignmentMode,
    // Null is a real value here (lock stayed out); falling back to the
    // segment's own field would attribute the previous join's slip.
    onsetLockBeats: incoming?.onsetLockBeats ?? null,
    barCount: segment.mixParams?.barCount ?? mix?.barCount ?? null,
    phraseShape: segment.mixParams?.phraseShape ?? null,
    sequentialHandoff: segment.mixParams?.sequentialHandoff ?? "legacy",
    landingFadeBars: segment.mixParams?.landingFadeBars ?? null,
    landingCarryBars: segment.mixParams?.landingCarryBars ?? null,
    landingIncomingFadeBars: segment.mixParams?.landingIncomingFadeBars ?? null,
    exitKind: segment.exitKind,
    mixOutMs: segment.mixOutMs,
    mixInMs: segment.mixInMs,
    incomingDropMs: incoming?.incomingDropMs ?? segment.incomingDropMs,
    outgoingLufs: outgoingAnalysis?.integratedLufs ?? null,
    incomingLufs: incomingAnalysis?.integratedLufs ?? null,
    camelotDistance: joinCamelotDistance(
      outgoingTrack?.camelotKey ?? null,
      incomingTrack?.camelotKey ?? null,
    ),
  };
}

function isAlignedType(type: TransitionType | null | undefined): boolean {
  return type === "phrase_mix" || type === "bass_swap";
}

function planHasAlignedTransition(plan: SetPlanV1): boolean {
  return plan.entries.some((entry) => isAlignedType(entry.transitionToNext?.type));
}

function mixParamsFromEntry(entry: SetPlanEntry): Partial<MixPresetParams> | null {
  const raw = entry.transitionToNext?.parameters;
  if (!raw) {
    return null;
  }
  const num = (key: string): number | undefined =>
    typeof raw[key] === "number" ? raw[key] : undefined;
  return {
    barCount:
      raw.barCount === 32 ? 32 : raw.barCount === 16 ? 16 : raw.barCount === 8 ? 8 : undefined,
    targetBpm: num("targetBpm") ?? null,
    crossoverHz: num("crossoverHz"),
    swapAtBar: num("swapAtBar"),
    lowHandoverBar: num("lowHandoverBar"),
    rampMs: num("rampMs"),
    lowAttenuationDb: num("lowAttenuationDb"),
    midDipDb: num("midDipDb"),
    mixInMs: num("mixInMs"),
    incomingDropMs: num("incomingDropMs"),
    sequentialHandoff:
      raw.sequentialHandoff === "early" || raw.sequentialHandoff === "supported"
        ? raw.sequentialHandoff
        : "legacy",
    ...(raw.landingFadeBars === 2 || raw.landingFadeBars === 4 || raw.landingFadeBars === 8
      ? { landingFadeBars: raw.landingFadeBars }
      : {}),
    ...(raw.landingCarryBars === 2 ||
    raw.landingCarryBars === 3.5 ||
    raw.landingCarryBars === 4 ||
    raw.landingCarryBars === 4.5
      ? { landingCarryBars: raw.landingCarryBars }
      : {}),
    ...(raw.landingIncomingFadeBars === 8 ||
    raw.landingIncomingFadeBars === 16 ||
    raw.landingIncomingFadeBars === 32
      ? { landingIncomingFadeBars: raw.landingIncomingFadeBars }
      : {}),
    ...(raw.lowFadeBars === 2 ||
    raw.lowFadeBars === 4 ||
    raw.lowFadeBars === 8 ||
    raw.lowFadeBars === 12 ||
    raw.lowFadeBars === 16
      ? { lowFadeBars: raw.lowFadeBars }
      : {}),
    phraseShape:
      raw.phraseShape === "sequential" ||
      raw.phraseShape === "complementary" ||
      raw.phraseShape === "landing"
        ? raw.phraseShape
        : undefined,
    intent:
      raw.intent === "sustain" || raw.intent === "lift" || raw.intent === "breather"
        ? raw.intent
        : undefined,
  };
}

function toMixSpec(
  type: TransitionType | "crossfade" | "phrase_mix" | "bass_swap" | null | undefined,
  barCount?: 8 | 16 | 32,
  params?: Partial<MixPresetParams> | null,
): MixTransitionSpec {
  const bars = normalizePhraseBars(barCount ?? params?.barCount);
  if (type === "phrase_mix") {
    const clamped = clampMixPresetParams({ ...params, barCount: bars }, bars);
    return { type: "phrase_mix", barCount: bars, params: clamped };
  }
  if (type === "bass_swap") {
    const clamped = clampMixPresetParams({ ...params, barCount: bars }, bars);
    return { type: "bass_swap", barCount: bars, bassSwap: clamped, params: clamped };
  }
  return { type: "crossfade" };
}

function collectAutomation(
  segments: PreparedSegment[],
  mixTypes: MixTransitionSpec[],
  rateRegionsVersion?: 2,
): AutomationEvent[] {
  const events: AutomationEvent[] = [];
  for (let i = 0; i < mixTypes.length; i += 1) {
    const outgoing = segments[i]!;
    const overlap = outgoing.overlapToNextMs ?? 0;
    if (overlap <= 0) {
      continue;
    }
    const fromPrev = i > 0 ? (segments[i - 1]!.overlapToNextMs ?? 0) : 0;
    const start =
      outgoing.timelineStartMs + playableOutputMs(outgoing, fromPrev, rateRegionsVersion) - overlap;
    const spec = mixTypes[i]!;
    const bars = normalizePhraseBars(spec.barCount);
    const barMs = overlap / bars;
    const expanded = expandPreset(spec.type, spec.params ?? spec.bassSwap, bars, barMs);
    for (const ev of expanded) {
      events.push({
        ...ev,
        atMs: start + (ev.atMs ?? 0),
        durationMs: ev.durationMs ?? 0,
      });
    }
  }
  return events;
}
