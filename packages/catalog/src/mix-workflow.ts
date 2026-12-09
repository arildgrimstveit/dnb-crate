import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import {
  APP_VERSION,
  DomainError,
  RENDER_CHECK_RESIDUAL_FAIL_MS,
  REPAIR_MAX_FULL_RENDERS,
  resolveCanonicalKeyConfidence,
  DEFAULT_LOUDNESS_TARGET_LUFS,
  DEFAULT_TRUE_PEAK_CEILING_DB,
  DEFAULT_RENDER_SAMPLE_RATE_HZ,
  DEFAULT_RENDER_EDGE_FADE_MS,
  DSP_ANALYZER_VERSION,
  DSP_ANALYZER_NAME,
  type AppConfig,
  type CreateSetPlanInput,
  type CreateSetPlanResult,
} from "@dnb-crate/domain";
import { attemptWorkflowResidualRepair } from "./planning/join-repair.ts";
import { buildFinalMixReport } from "./render/mix-report.ts";
import type { CatalogService } from "./service.ts";
import type { TrackRepository } from "./repository.ts";
import type { AnalysisRepository } from "./analysis-repository.ts";
import type { AnalysisJobRepository } from "./analysis-job-repository.ts";
import type { AnalysisCoordinator } from "./analysis/coordinator.ts";
import type { RenderJobRepository } from "./render-job-repository.ts";
import type { MixWorkflowRepository, MixWorkflow } from "./mix-workflow-repository.ts";
import type { PreflightService, MixIssue } from "./preflight.ts";
import { fingerprintFile } from "./fingerprint.ts";
import { dspFreshness } from "./analysis/dsp-identity.ts";

/** One bounded step per existing worker tick; child jobs never wait on this coordinator. */
export class MixWorkflowCoordinator {
  canRun: () => boolean = () => false;
  private active: Promise<void> | null = null;
  private stopped = false;
  private activeId: string | null = null;
  private abort = new AbortController();
  private readonly settingsIdentity: string;
  private readonly effectiveSettings: MixWorkflow["effectiveSettings"];
  private readonly bpmMin: number | null;
  private readonly bpmMax: number | null;
  constructor(
    config: AppConfig,
    readonly repository: MixWorkflowRepository,
    private service: CatalogService,
    private tracks: TrackRepository,
    private analyses: AnalysisRepository,
    private jobs: AnalysisJobRepository,
    private analysis: AnalysisCoordinator,
    private renders: RenderJobRepository,
    readonly preflight: PreflightService,
  ) {
    this.effectiveSettings = {
      appVersion: APP_VERSION,
      dspVersion: DSP_ANALYZER_VERSION,
      keyAnalysis: config.analysis?.keyAnalysis ?? "auto",
      loudnessTargetLufs: config.loudnessTargetLufs ?? DEFAULT_LOUDNESS_TARGET_LUFS,
      truePeakCeilingDb: config.truePeakCeilingDb ?? DEFAULT_TRUE_PEAK_CEILING_DB,
      sampleRateHz: config.renderSampleRateHz ?? DEFAULT_RENDER_SAMPLE_RATE_HZ,
      edgeFadeMs: config.renderEdgeFadeMs ?? DEFAULT_RENDER_EDGE_FADE_MS,
      prefetch: config.analysis?.prefetch ?? 1,
    };
    const { enrichment: _enrichment, logLevel: _logLevel, ...settings } = config;
    this.settingsIdentity = createHash("sha256")
      .update(JSON.stringify({ settings, app: APP_VERSION, dsp: DSP_ANALYZER_VERSION }))
      .digest("hex");
    // R10: the workflow's freshness decision must see the same analysis
    // inputs (configured tempo bounds) as the coordinator and the
    // repository's stale-scope selection.
    this.bpmMin = config.analysis?.bpmMin ?? null;
    this.bpmMax = config.analysis?.bpmMax ?? null;
  }
  start(input: {
    brief: CreateSetPlanInput;
    requestToken: string;
    autoRepair?: boolean;
  }): MixWorkflow {
    return this.repository.start(input, this.settingsIdentity, this.effectiveSettings);
  }
  get(id: string): MixWorkflow {
    return this.repository.get(id);
  }
  async resume(id: string): Promise<MixWorkflow> {
    if (this.activeId === id) await this.active;
    const row = this.get(id);
    if (row.status === "running" || row.status === "queued" || row.status === "succeeded")
      return row;
    this.service.refreshRenderDependencies();
    if (row.renderJobId) {
      const child = this.renders.findById(row.renderJobId);
      if (child?.status === "running" || child?.status === "queued") {
        row.status = "queued";
        row.stage = "render";
        this.repository.save(row);
        return row;
      }
    }
    if (row.candidates) await this.assertSources(row);
    if (row.planId) {
      const preflight = await this.preflight.check();
      if (!preflight.ready) {
        row.issues = preflight.issues;
        this.repository.save(row);
        return row;
      }
      const child = row.renderJobId ? this.renders.findById(row.renderJobId) : null;
      if (child?.status === "failed" || child?.status === "cancelled") row.renderJobId = null;
      row.stage = row.renderJobId ? "render" : "validate";
      row.settingsIdentity = this.settingsIdentity;
    } else {
      const preflight = await this.preflight.check();
      if (!preflight.ready) {
        row.issues = preflight.issues;
        this.repository.save(row);
        return row;
      }
      const keyfinder = preflight.dependencies.keyfinder;
      let needsWork = false;
      for (const id of Object.keys(row.candidates ?? {})) {
        if (await this.needsMixAnalysis(id, this.effectiveSettings.keyAnalysis)) {
          needsWork = true;
          break;
        }
      }
      const recheck =
        (keyfinder != null && keyfinder !== row.dependencies.keyfinder) ||
        row.effectiveSettings.dspVersion !== this.effectiveSettings.dspVersion;
      row.dependencies = preflight.dependencies;
      if (row.candidates) {
        for (const child of row.analysisJobIds) this.jobs.retry(child, recheck || needsWork);
        row.stage =
          !recheck && !needsWork && row.completedStages.includes("analysis") ? "plan" : "analysis";
      } else {
        row.stage = "preflight";
        row.completedStages = [];
      }
      row.settingsIdentity = this.settingsIdentity;
    }
    row.effectiveSettings = this.effectiveSettings;
    row.status = "queued";
    row.issues = [];
    this.repository.save(row);
    return row;
  }
  cancel(id: string): MixWorkflow {
    const row = this.get(id);
    if (row.status === "succeeded" || row.status === "cancelled") return row;
    if (this.activeId === id) this.abort.abort();
    row.status = "cancelled";
    this.repository.save(row);
    // A step may still be settling (awaiting a child or a final guarded save).
    // Wait for it, then re-assert cancellation so a late save or a child job
    // registered after this point cannot resurrect the workflow.
    const active = this.activeId === id ? this.active : null;
    if (active) {
      void active.catch(() => {});
    }
    const finalize = () => {
      const current = this.get(id);
      if (current.status !== "cancelled") {
        current.status = "cancelled";
        this.repository.save(current);
      }
      for (const child of current.analysisJobIds) this.analysis.cancel(child);
      if (current.renderJobId && this.renders.findById(current.renderJobId))
        this.service.cancelRenderJob(current.renderJobId, true);
      return current;
    };
    // cancel() is synchronous from the caller's perspective; the settle pass
    // runs as a microtask so ownership of `active` cannot deadlock the caller.
    if (active) {
      void active.then(finalize, finalize);
      return row;
    }
    for (const child of row.analysisJobIds) this.analysis.cancel(child);
    if (row.renderJobId && this.renders.findById(row.renderJobId))
      this.service.cancelRenderJob(row.renderJobId, true);
    return row;
  }
  async wait(id: string): Promise<MixWorkflow> {
    for (;;) {
      const row = this.get(id);
      if (row.status !== "running" && row.status !== "queued") return row;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  kick(): void {
    if (this.activeId && this.get(this.activeId).status === "cancelled") this.abort.abort();
    if (this.stopped || !this.canRun() || this.active) return;
    const next = this.repository.next();
    if (!next) return;
    let row = next;
    this.activeId = row.id;
    this.abort = new AbortController();
    this.active = this.step(row)
      .catch((error: unknown) => {
        row = this.get(row.id);
        if (row.status === "cancelled") return;
        const sourceChanged =
          error instanceof DomainError && error.details?.workflowCode === "SOURCE_CHANGED";
        row.status = sourceChanged
          ? "blocked"
          : row.stage === "plan" || row.stage === "validate" || row.stage === "preflight"
            ? "blocked"
            : "failed";
        row.issues.push(
          this.issue(
            sourceChanged ? "SOURCE_CHANGED" : "STAGE_FAILED",
            row.stage,
            sourceChanged
              ? "Candidate sources changed after scanning."
              : "The stage could not complete.",
            sourceChanged
              ? "Start a new workflow; any existing plan is preserved."
              : row.stage === "plan" || row.stage === "validate"
                ? "Inspect planning readiness and plan quality. Add suitable tracks or start a new workflow with an explicitly revised brief."
                : "Check dependencies and source readability, then resume this workflow.",
          ),
        );
        this.repository.save(row);
      })
      .finally(() => {
        this.active = null;
        this.activeId = null;
      });
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    await this.active;
  }
  private issue(code: string, stage: string, message: string, nextAction: string): MixIssue {
    return { code, stage, message, nextAction, severity: "error", retryable: true };
  }
  private async needsMixAnalysis(
    id: string,
    keyAnalysis: string | number | boolean | null | undefined,
  ): Promise<boolean> {
    const track = this.tracks.findById(id);
    if (!track || track.fileMissing) return false;
    const dspRow = this.analyses.findByTrackId(id, DSP_ANALYZER_NAME);
    const dspStage = this.analyses.getStage(id, "dsp");
    // R10: share the coordinator's freshness contract (dspFreshness) so
    // tempo-bound, anchor, and reference-lock changes schedule the same way
    // here as in stale-scope selection. The old bare-version comparison
    // treated a custom-identity row as stale (redundant scheduling) and a
    // default-identity row as current after a tempo-config change (missed
    // re-analysis).
    const freshness = dspFreshness({
      hasAnalysisRow: Boolean(dspRow),
      analyzerVersion: dspRow?.analyzerVersion ?? null,
      analysisStatus: track.analysisStatus,
      fileFingerprint: track.fileFingerprint,
      stageState: dspStage?.state ?? null,
      stageFingerprint: dspStage?.fingerprint ?? null,
      stageIdentity: dspStage?.identity ?? null,
      referenceBpm: dspRow?.referenceBpm ?? null,
      trackBpm: track.bpm ?? null,
      trackBpmSource: track.bpmSource ?? null,
      beatAnchorMs: this.analyses.getBeatAnchorMs(id),
      bpmMin: this.bpmMin,
      bpmMax: this.bpmMax,
    });
    if (!freshness.current) return true;
    // Q02 strong tier: a mid-byte edit preserves the weak fingerprint, so
    // scheduling must also consult the stage's strong content identity
    // before trusting the analysis that backs this workflow's plan.
    if (await this.analysis.strongStale(id)) return true;
    if (keyAnalysis === "off") return false;
    if (track.keySource === "manual" || track.keySource === "published") return false;
    const key = this.analyses.getStage(id, "key");
    return key?.state !== "succeeded" || key.fingerprint !== track.fileFingerprint;
  }
  private advance(row: MixWorkflow, stage: MixWorkflow["stage"]): void {
    if (!row.completedStages.includes(row.stage)) row.completedStages.push(row.stage);
    row.stage = stage;
    row.progress = null;
  }
  private async assertSources(row: MixWorkflow): Promise<void> {
    for (const [id, fingerprint] of Object.entries(row.candidates ?? {})) {
      const track = this.tracks.findById(id);
      if (!track || track.fileMissing)
        throw new DomainError("AUDIO_FILE_UNAVAILABLE", "Sources changed or missing.", {
          details: { workflowCode: "SOURCE_CHANGED" },
        });
      const metadata = await stat(track.filePath);
      if ((await fingerprintFile(track.filePath, metadata)) !== fingerprint)
        throw new DomainError(
          "AUDIO_FILE_UNAVAILABLE",
          "Sources changed. Start a new workflow to preserve the existing plan.",
          { details: { workflowCode: "SOURCE_CHANGED" } },
        );
    }
  }
  private async step(row: MixWorkflow): Promise<void> {
    // A cancel may have landed between kick()'s read and this step; never
    // resurrect a cancelled workflow by writing "running" over it.
    if (this.get(row.id).status === "cancelled") return;
    row.status = "running";
    this.repository.save(row);
    if (row.settingsIdentity !== this.settingsIdentity) {
      row.status = "blocked";
      row.issues.push(
        this.issue(
          "SETTINGS_CHANGED",
          row.stage,
          "Effective settings changed since submission.",
          "Resume before planning, or start a new workflow if a plan already exists.",
        ),
      );
    } else if (row.stage === "preflight") {
      const report = await this.preflight.check();
      row.issues = report.issues;
      row.dependencies = report.dependencies;
      if (!report.ready) row.status = "blocked";
      else this.advance(row, "scan");
    } else if (row.stage === "scan") {
      const scan = await this.service.scanLibrary();
      if (scan.warnings.length)
        row.issues.push({
          ...this.issue(
            "SCAN_WARNINGS",
            "scan",
            "Some library files or roots could not be scanned.",
            "Inspect library:scan diagnostics; readable candidates will still be considered.",
          ),
          severity: "warning",
          count: scan.warnings.length,
        });
      row.candidates = {};
      const unreadable: string[] = [];
      for (const track of this.tracks.listAll()) {
        if (track.fileMissing) continue;
        try {
          const info = await stat(track.filePath);
          if ((await fingerprintFile(track.filePath, info)) !== track.fileFingerprint)
            throw new Error();
          row.candidates[track.id] = track.fileFingerprint;
        } catch {
          unreadable.push(track.id);
        }
      }
      if (unreadable.length)
        row.issues.push({
          ...this.issue(
            "UNREADABLE_SOURCE",
            "scan",
            "Some catalog sources are unreadable or changed during scanning.",
            "Repair these sources and rescan; remaining readable tracks will be considered.",
          ),
          severity: "warning",
          trackIds: unreadable,
          count: unreadable.length,
        });
      this.advance(row, "analysis");
    } else if (row.stage === "analysis") {
      const candidateIds = Object.keys(row.candidates ?? {});
      const trackFor = (id: string) => {
        const track = this.tracks.findById(id);
        return track && !track.fileMissing ? track : null;
      };
      const ids = candidateIds.filter((id) => trackFor(id) != null);
      const missingKeys = ids.filter(
        (id) =>
          resolveCanonicalKeyConfidence(trackFor(id)!, this.analyses.findKeyAnalysis(id)) < 0.5,
      );
      const missingKeySet = new Set(missingKeys);
      const keyedDuration = ids.reduce(
        (sum, id) => sum + (missingKeySet.has(id) ? 0 : trackFor(id)!.durationMs),
        0,
      );
      const requestedDuration = row.brief.targetDurationMinutes
        ? row.brief.targetDurationMinutes * 60000
        : (row.brief.targetDurationMs ?? 3600000);
      // Without a KeyFinder executable the key stage never runs, so missing keys
      // cannot be filled by any amount of analysis: block immediately instead
      // of after chunked jobs have spun up.
      if (
        !row.dependencies.keyfinder &&
        row.effectiveSettings.keyAnalysis !== "off" &&
        missingKeys.length > 0 &&
        keyedDuration < requestedDuration
      ) {
        row.status = "blocked";
        row.issues.push(
          this.issue(
            "KEYFINDER_REQUIRED",
            "analysis",
            "Available keyed material cannot cover the requested duration and automatic key detection is unavailable.",
            "Install KeyFinder or configure keyfinderPath, then resume; alternatively provide valid manual/published keys.",
          ),
        );
        if (this.get(row.id).status !== "cancelled") this.repository.save(row);
        return;
      }

      const children = row.analysisJobIds.map((id) => this.jobs.require(id));
      const assigned = new Set(children.flatMap((job) => job.trackIds));
      const remaining: string[] = [];
      for (const id of ids) {
        if (!(await this.needsMixAnalysis(id, row.effectiveSettings.keyAnalysis))) continue;
        if (!assigned.has(id)) remaining.push(id);
      }
      const active = children.find((job) => job.status === "running" || job.status === "queued");
      row.progress = { completed: ids.length - remaining.length, total: ids.length };
      if (!active) {
        if (children.some((job) => job.status === "failed" || job.status === "cancelled")) {
          row.status = "failed";
          row.issues.push(
            this.issue(
              "ANALYSIS_INTERRUPTED",
              "analysis",
              "An analysis job was interrupted.",
              "Resume to reuse successful per-track stages and retry remaining analysis.",
            ),
          );
        } else {
          if (remaining.length) {
            if (this.get(row.id).status === "cancelled" || this.stopped) return;
            this.repository.db.transaction(() => {
              const job = this.jobs.insertQueued(remaining.slice(0, 100));
              row.analysisJobIds.push(job.id);
              this.repository.save(row);
            })();
          } else {
            const missing = ids.filter((id) => {
              const track = trackFor(id);
              return !track?.musicalKey || this.analyses.getStage(id, "key")?.state === "failed";
            });
            if (missing.length)
              row.issues.push({
                ...this.issue(
                  "MISSING_KEY_EVIDENCE",
                  "analysis",
                  "Some tracks lack current key evidence.",
                  "Install KeyFinder and retry analysis, or provide manual/published keys.",
                ),
                severity: "warning",
                trackIds: missing,
                count: missing.length,
              });
            this.advance(row, "plan");
          }
        }
      }
    } else if (row.stage === "plan") {
      if ((await this.preflight.keyIdentity()) !== row.dependencies.keyfinder) {
        row.status = "blocked";
        row.issues.push(
          this.issue(
            "KEY_DEPENDENCY_CHANGED",
            "plan",
            "The key executable changed after analysis.",
            "Resume to recheck affected key stages before planning.",
          ),
        );
        if (this.get(row.id).status !== "cancelled") this.repository.save(row);
        return;
      }
      await this.assertSources(row);
      if (this.get(row.id).status === "cancelled" || this.stopped) return;
      let planned: CreateSetPlanResult | null = null;
      this.repository.db.transaction(() => {
        const failedDsp = new Set(
          row.analysisJobIds.flatMap((id) => this.jobs.require(id).failedTrackIds),
        );
        planned = this.service.createSetPlan(
          row.brief,
          new Set(Object.keys(row.candidates ?? {}).filter((id) => !failedDsp.has(id))),
        );
        row.planId = planned.plan.id;
      })();
      // L02 (19 October loudness investigation): before the plan is
      // finalized, guarantee usable loudness evidence for the tracks it
      // actually plays — loudness-only jobs that never touch beat grids
      // or keys. The incident catalog was DSP-current with zero loudness
      // rows; planning then silently used integrated fallback. Failures
      // are honest warnings here; the L00 measured gate remains the
      // enforcement point at verification.
      const backfill = await this.service.backfillLoudnessEvidence({
        trackIds: planned!.plan.entries.map((entry) => entry.trackId),
      });
      if (backfill.measured.length > 0 && row.planId) {
        // Re-solve sequence gains and re-stamp frozen loudness profiles onto
        // resolvedJoin contracts from the freshly backfilled series BEFORE
        // validation and the first render (L02 + L03 + L04).
        this.service.solvePlanSequenceGains(row.planId, { apply: true });
      }
      if (backfill.failed.length > 0) {
        row.issues.push({
          ...this.issue(
            "LOUDNESS_EVIDENCE_MISSING",
            "plan",
            `${backfill.failed.length} planned track(s) have no usable loudness series: ${backfill.failed
              .map((failure) => `${failure.trackId} (${failure.reason})`)
              .join("; ")}. Gains fall back to integrated whole-track values for those tracks.`,
            "Run analysis:loudness after fixing the reported sources, or re-render; the measured level check still gates verification.",
          ),
          severity: "warning",
        });
      }
      if (this.get(row.id).status !== "cancelled" && !this.stopped) {
        this.advance(row, "validate");
        this.repository.save(row);
      }
      return;
    } else if (row.stage === "validate") {
      const conditional = await this.preflight.checkPlan(this.service.getSetPlan(row.planId!));
      row.issues.push(...conditional);
      if (conditional.length) {
        row.status = "blocked";
        if (this.get(row.id).status !== "cancelled") this.repository.save(row);
        return;
      }
      const quality = this.service.reportSetPlanQuality(row.planId!);
      const validation = await this.service.validateSavedSetPlan(row.planId!);
      if (
        quality.partial ||
        !quality.readyForAudition ||
        !validation.valid ||
        !validation.renderReadiness?.ready
      ) {
        row.status = "blocked";
        row.issues.push(
          this.issue(
            "PLAN_NOT_READY",
            "validate",
            `Plan does not satisfy strict quality or render requirements: ${quality.partialReasons.join(", ") || "render readiness"}.`,
            "Inspect plan:quality and plan:validate. Install required native tools, add suitable material, or start a new workflow with an explicitly revised brief.",
          ),
        );
        for (const issue of validation.renderReadiness?.issues ?? [])
          row.issues.push(
            this.issue(
              issue.code,
              "validate",
              issue.message.replace(/([A-Za-z]:)?[/\\][^ ]+/g, "[configured source]"),
              "Resolve the reported render prerequisite, then resume.",
            ),
          );
      } else {
        this.service.assertPlanReadyForRender(row.planId!);
        row.renderJobId ??= crypto.randomUUID();
        if (!row.renderJobIds.includes(row.renderJobId)) row.renderJobIds.push(row.renderJobId);
        this.advance(row, "render");
      }
    } else if (row.stage === "render") {
      let job = this.renders.findById(row.renderJobId!);
      if (!job) {
        await this.assertSources(row);
        if (this.get(row.id).status === "cancelled" || this.stopped) return;
        await this.service.startSetRender({
          setPlanId: row.planId!,
          workflowJobId: row.renderJobId!,
          deferListenPublish: true,
          shouldEnqueue: () => !this.stopped && this.get(row.id).status !== "cancelled",
        });
        job = this.renders.findById(row.renderJobId!);
      }
      if (job?.status === "succeeded") this.advance(row, "check");
      else if (job?.status === "failed" || job?.status === "cancelled") {
        row.status = "failed";
        row.issues.push(
          this.issue(
            "RENDER_FAILED",
            "render",
            "The render job failed or was cancelled; any retained master remains available.",
            "Inspect render:status. Start a new workflow after correcting the failure.",
          ),
        );
      }
    } else if (row.stage === "check") {
      const job = this.service.getRenderStatus(row.renderJobId!);
      const check = await this.service.checkRender(row.renderJobId!, this.abort.signal);
      const masterValid = job.outputRootRelativePath
        ? await this.preflight.verifyOutput(
            job.outputRootRelativePath,
            check.durationMs,
            job.outputChecksumSha256,
            this.abort.signal,
          )
        : false;
      const listenValid = job.listenRootRelativePath
        ? await this.preflight.verifyOutput(
            job.listenRootRelativePath,
            check.durationMs,
            this.renders.findById(row.renderJobId!)?.manifest?.listenChecksumSha256,
            this.abort.signal,
          )
        : false;
      const verified = check.ok && masterValid && listenValid;
      const levelBlocked = check.joins.filter((join) => join.levelStepStatus !== "pass");
      const unverifiedListen = (pathStr: string | null): string | null =>
        pathStr && pathStr.endsWith(".listen.flac") ? null : pathStr;
      const pushLevelUnverifiedIssue = () => {
        if (levelBlocked.length > 0) {
          row.issues.push(
            this.issue(
              "LOUDNESS_STEP_UNVERIFIED",
              "check",
              `${levelBlocked.length} join(s) failed loudness-continuity verification under policy ${check.measurementPolicy}: ${levelBlocked
                .map((join) => `join ${join.order} ${join.levelStepReason}`)
                .join("; ")}.`,
              "Inspect render:check. Adjust gains or windows for the failing joins (or replace the track), then re-render; an unmeasured join needs fresh level evidence, not a pass.",
            ),
          );
        }
      };
      // Only attempt loudness repair when loudness is the blocking class:
      // never spend preview/full renders if an unrepairable gate (interior
      // silence, window in silence, stored-grid residual, duration error)
      // also failed.
      const hasNonLoudnessFailure =
        check.interiorSilence.length > 0 ||
        check.joins.some((join) => join.windowInSilence) ||
        check.durationStatus === "fail" ||
        check.failures.some((failure) => failure.includes("stored-grid residual"));
      // L06: bounded loudness repair in the normal workflow. The first
      // remedy class is a JOINT GAIN adjustment (the L04 sequence
      // solver over the whole connected chain, pins respected); the
      // repair re-renders and re-checks through the same verified path.
      // Budget: two extra renders per workflow. Never retries identical
      // gains, never widens limits, rolls back rejected mutations, and
      // persists every attempt on the row for idempotent resume.
      const autoRepairEnabled = row.autoRepair !== false;
      const residualBlocked = check.joins.filter(
        (join) =>
          (join.template === "phrase_mix" || join.template === "bass_swap") &&
          join.evidenceSource === "frozen-manifest" &&
          join.storedGridResidualMs != null &&
          Math.abs(join.storedGridResidualMs) > RENDER_CHECK_RESIDUAL_FAIL_MS,
      );
      const onlyResidualFailure =
        !verified &&
        residualBlocked.length > 0 &&
        levelBlocked.length === 0 &&
        check.interiorSilence.length === 0 &&
        !check.joins.some((join) => join.windowInSilence) &&
        check.durationStatus !== "fail";
      // W3.3: automatic repair for STORED_GRID_RESIDUAL (Decision D4: on by
      // default, max REPAIR_MAX_FULL_RENDERS extra renders, never alters pins).
      if (
        autoRepairEnabled &&
        onlyResidualFailure &&
        !this.stopped &&
        this.get(row.id).status !== "cancelled"
      ) {
        const scheduled = await attemptWorkflowResidualRepair(
          this.service,
          row,
          residualBlocked,
          REPAIR_MAX_FULL_RENDERS,
        );
        if (scheduled) {
          this.repository.save(row);
          return;
        }
      }
      const repairAttempts = row.loudnessRepairs ?? [];
      const repairBudget = 2;
      if (
        autoRepairEnabled &&
        !verified &&
        levelBlocked.length > 0 &&
        !hasNonLoudnessFailure &&
        repairAttempts.length < repairBudget &&
        !this.stopped &&
        this.get(row.id).status !== "cancelled"
      ) {
        const storedSnapshot = this.service.setPlans.findById(row.planId!);
        const planRow = storedSnapshot?.plan ?? this.service.getSetPlan(row.planId!);
        const restoreSnapshot = () => {
          if (storedSnapshot) {
            this.service.setPlans.save(
              storedSnapshot.plan,
              storedSnapshot.seed,
              storedSnapshot.explanation,
            );
          }
        };
        const solved = this.service.solvePlanSequenceGains(row.planId!, { apply: false });
        const attempt = {
          at: new Date().toISOString(),
          measurementPolicy: check.measurementPolicy,
          planRevision: planRow.updatedAt,
          failingJoinOrders: levelBlocked.map((join) => join.order),
          proposedGains:
            solved.status === "solved"
              ? solved.gains.map((gain) => ({ entryId: gain.entryId, gainDb: gain.gainDb }))
              : [],
          renderJobId: null as string | null,
          previewRenderId: null as string | null,
          previewVerdict: null as "pass" | "review" | "fail" | "unmeasured" | null,
          windowDurationMs: null as number | null,
          outcome: "",
          blocking: solved.status === "unsatisfiable" ? solved.blocking : null,
        };
        row.loudnessRepairs = [...repairAttempts, attempt];
        const verifyPreview = async (
          transitionId: string,
        ): Promise<"pass" | "review" | "fail" | "unmeasured" | "unavailable"> => {
          const preview = await this.service.createTransitionPreview({
            setPlanId: row.planId!,
            transitionId,
          });
          const previewDone = await this.service.waitForRenderJob(preview.job.id, 180_000);
          if (
            previewDone.status !== "succeeded" ||
            this.get(row.id).status === "cancelled" ||
            this.stopped
          ) {
            return "unavailable";
          }
          const previewCheck = await this.service.checkRender(previewDone.id, this.abort.signal, {
            audioVerification: "off",
          });
          const previewJoin = previewCheck.joins[0];
          attempt.previewRenderId = previewDone.id;
          attempt.previewVerdict = previewJoin?.levelStepStatus ?? "unmeasured";
          return attempt.previewVerdict;
        };
        // L06 window remedy: iterate through ALL distinct overlap-length
        // candidates (8 bars, 16 bars, half-duration), always starting from
        // the clean snapshot so rejected gain/window edits never accumulate.
        const tryWindowRemedy = async (): Promise<
          { scheduled: true; renderJobId: string } | { scheduled: false; reason: string }
        > => {
          if (repairAttempts.some((prior) => prior.windowDurationMs != null)) {
            return {
              scheduled: false,
              reason: "window remedy already tried in an earlier attempt",
            };
          }
          restoreSnapshot();
          const failingOrder = levelBlocked[0]!.order;
          const basePlan = this.service.getSetPlan(row.planId!);
          const entry = basePlan.entries[failingOrder];
          const transition = entry?.transitionToNext ?? null;
          if (!entry || !transition) {
            return { scheduled: false, reason: "failing join has no editable transition" };
          }
          const barMs =
            basePlan.targetBpm != null && basePlan.targetBpm > 0
              ? (4 * 60_000) / basePlan.targetBpm
              : (4 * 60_000) / 174;
          const incomingEntry = basePlan.entries[failingOrder + 1] ?? null;
          const maxOverlap = Math.min(
            entry.sourceEndMs - entry.sourceStartMs - 2_000,
            incomingEntry
              ? incomingEntry.sourceEndMs - incomingEntry.sourceStartMs - 2_000
              : entry.sourceEndMs - entry.sourceStartMs - 2_000,
          );
          const candidates = [
            Math.round(8 * barMs),
            Math.round(16 * barMs),
            Math.round(transition.durationMs / 2),
          ]
            .map((ms) =>
              Math.min(Math.max(1_000, Math.min(120_000, ms)), Math.max(1_000, maxOverlap)),
            )
            .filter((ms, index, all) => all.indexOf(ms) === index)
            .filter((ms) => Math.abs(ms - transition.durationMs) >= 500);
          if (candidates.length === 0) {
            return { scheduled: false, reason: "no alternative overlap length available" };
          }
          let lastReason = "no window alternative verified";
          for (const alternative of candidates) {
            restoreSnapshot();
            try {
              this.service.updateSetPlan({
                setPlanId: row.planId!,
                setTransition: {
                  entryId: entry.id,
                  type: transition.type,
                  durationMs: alternative,
                },
              });
            } catch (error) {
              lastReason = `window alternative ${alternative} ms was rejected by plan validation: ${error instanceof Error ? error.message : String(error)}`;
              continue;
            }
            const validation = await this.service.validateSavedSetPlan(row.planId!);
            if (!validation.valid || !validation.renderReadiness?.ready) {
              lastReason = `window alternative ${alternative} ms failed render readiness`;
              continue;
            }
            try {
              this.service.assertPlanReadyForRender(row.planId!);
            } catch (error) {
              lastReason = `window alternative ${alternative} ms failed plan quality: ${error instanceof Error ? error.message : String(error)}`;
              continue;
            }
            attempt.windowDurationMs = alternative;
            const updatedTransitionId =
              this.service.getSetPlan(row.planId!).entries[failingOrder]?.transitionToNext?.id ??
              transition.id;
            const verdict = await verifyPreview(updatedTransitionId);
            if (verdict === "fail") {
              lastReason = `window alternative ${alternative} ms still measures a severe discontinuity in preview`;
              continue;
            }
            const repairRenderId = crypto.randomUUID();
            attempt.outcome = "window-adjusted-re-render";
            attempt.renderJobId = repairRenderId;
            row.renderJobId = repairRenderId;
            if (!row.renderJobIds.includes(repairRenderId)) row.renderJobIds.push(repairRenderId);
            row.stage = "render";
            row.progress = null;
            row.issues.push({
              ...this.issue(
                "LOUDNESS_REPAIR_WINDOW_APPLIED",
                "check",
                `Loudness repair: gains could not fix join ${failingOrder}, so the transition was re-windowed to ${alternative} ms and preview-verified (${verdict}); re-rendering and re-checking.`,
                "No action needed; the workflow re-verifies the repaired render before delivering.",
              ),
              severity: "warning",
            });
            return { scheduled: true, renderJobId: repairRenderId };
          }
          // Every window candidate failed: roll back so the saved plan stays
          // cleanly at its pre-attempt state.
          restoreSnapshot();
          return { scheduled: false, reason: lastReason };
        };
        const currentGains = new Map(planRow.entries.map((entry) => [entry.id, entry.gainDb]));
        const gainsChanged =
          solved.status === "solved" &&
          solved.gains.some((gain) => currentGains.get(gain.entryId) !== gain.gainDb);
        if (solved.status === "unsatisfiable" || !gainsChanged) {
          const windowAttempt = await tryWindowRemedy();
          if (windowAttempt.scheduled) {
            this.repository.save(row);
            return;
          }
          attempt.outcome = solved.status === "unsatisfiable" ? "unsatisfiable" : "no-gain-change";
          if (attempt.windowDurationMs != null) {
            attempt.outcome = "window-preview-rejected";
          }
          pushLevelUnverifiedIssue();
          row.result = {
            verified: false,
            master: job.outputRootRelativePath,
            listen: unverifiedListen(job.listenRootRelativePath),
            trackCount: this.service.getSetPlan(row.planId!).entries.length,
            durationMs: check.durationMs,
          };
          row.status = "failed";
          row.issues.push(
            this.issue(
              "LOUDNESS_REPAIR_BLOCKED",
              "check",
              solved.status === "unsatisfiable"
                ? `Loudness repair could not find feasible gains: ${solved.blocking!.kind} — ${solved.blocking!.detail}.${attempt.windowDurationMs != null ? ` A ${attempt.windowDurationMs} ms window alternative was tried and its preview still failed (${windowAttempt.reason}).` : ""}`
                : `Loudness repair found no gain adjustment to make.${attempt.windowDurationMs != null ? ` A ${attempt.windowDurationMs} ms window alternative was tried and its preview still failed (${windowAttempt.reason}).` : ""} The failure needs a window or track change beyond the automated remedies.`,
              "Adjust the failing join's windows or replace a track via plan:update, then start a new workflow.",
            ),
          );
          this.repository.save(row);
          return;
        }
        const applied = this.service.solvePlanSequenceGains(row.planId!, { apply: true });
        if (applied.status === "solved" && applied.applied) {
          const failingOrder = levelBlocked[0]!.order;
          const transitionId =
            this.service.getSetPlan(row.planId!).entries[failingOrder]?.transitionToNext?.id ??
            null;
          let previewRejected: string | null = null;
          if (transitionId != null) {
            const verdict = await verifyPreview(transitionId);
            if (verdict === "fail") {
              previewRejected = "the gain preview still measures a severe discontinuity";
            }
          }
          if (previewRejected != null) {
            // Roll back the rejected gain proposal BEFORE trying the window
            // remedy so failed gains never stay mutated on the saved plan.
            restoreSnapshot();
            const windowAttempt = await tryWindowRemedy();
            if (windowAttempt.scheduled) {
              this.repository.save(row);
              return;
            }
            attempt.outcome = "preview-rejected";
            if (attempt.windowDurationMs != null) {
              attempt.outcome = "window-preview-rejected";
            }
            pushLevelUnverifiedIssue();
            row.result = {
              verified: false,
              master: job.outputRootRelativePath,
              listen: unverifiedListen(job.listenRootRelativePath),
              trackCount: this.service.getSetPlan(row.planId!).entries.length,
              durationMs: check.durationMs,
            };
            row.status = "failed";
            row.issues.push(
              this.issue(
                "LOUDNESS_REPAIR_PREVIEW_REJECTED",
                "check",
                `Short-preview verification still measures a severe loudness discontinuity (${previewRejected}; ${windowAttempt.reason}); the full render was not spent.`,
                "The gain and window remedies cannot fix this join - adjust its windows or replace a track via plan:update, then start a new workflow.",
              ),
            );
            this.repository.save(row);
            return;
          }
          const repairRenderId = crypto.randomUUID();
          attempt.outcome = "gain-adjusted-re-render";
          attempt.renderJobId = repairRenderId;
          row.renderJobId = repairRenderId;
          if (!row.renderJobIds.includes(repairRenderId)) row.renderJobIds.push(repairRenderId);
          row.stage = "render";
          row.progress = null;
          row.issues.push({
            ...this.issue(
              "LOUDNESS_REPAIR_APPLIED",
              "check",
              `Loudness repair attempt ${repairAttempts.length + 1} of ${repairBudget}: applied solved sequence gains (${solved.gains
                .filter((gain) => currentGains.get(gain.entryId) !== gain.gainDb)
                .map(
                  (gain) =>
                    `${gain.entryId.slice(0, 8)} ${currentGains.get(gain.entryId)} -> ${gain.gainDb} dB`,
                )
                .join(", ")}); re-rendering and re-checking.`,
              "No action needed; the workflow re-verifies the repaired render before delivering.",
            ),
            severity: "warning",
          });
          this.repository.save(row);
          return;
        }
        restoreSnapshot();
        attempt.outcome = "apply-failed";
        pushLevelUnverifiedIssue();
        row.issues.push(
          this.issue(
            "LOUDNESS_REPAIR_BLOCKED",
            "check",
            "Loudness repair failed while applying the solved gains.",
            "Inspect plan:get; the original failure remains in render:check.",
          ),
        );
        row.status = "failed";
        this.repository.save(row);
        return;
      }
      if (job.warnings.length || check.warnings.length)
        row.issues.push({
          ...this.issue(
            "RENDER_WARNINGS",
            "check",
            "The renderer or final checks reported warnings.",
            "Inspect render:manifest and render:check for details.",
          ),
          severity: "warning",
          count: job.warnings.length + check.warnings.length,
        });
      // L05: promote the job-staged listen copy to the friendly plan-name
      // path ONLY after every check has passed. Unverified bytes never
      // overwrite an existing friendly listen file.
      const finalListen = verified
        ? ((await this.service.promoteVerifiedListen(row.renderJobId!)) ??
          job.listenRootRelativePath)
        : unverifiedListen(job.listenRootRelativePath);
      const finalPlan = row.planId ? this.service.getSetPlan(row.planId) : null;
      const finalManifest = this.renders.findById(row.renderJobId!)?.manifest ?? null;
      const tracksById = new Map(
        this.tracks.listAll().map((t) => [t.id, { artist: t.artist, title: t.title }]),
      );
      const repairRemedies = [
        ...(row.repairs ?? []).map((r) => `${r.diagnosis}:${r.remedy}`),
        ...(row.loudnessRepairs ?? []).map((r) => `LOUDNESS:${r.outcome}`),
      ];
      const report = buildFinalMixReport({
        plan: finalPlan,
        manifest: finalManifest,
        check,
        tracksById,
        master: job.outputRootRelativePath,
        listen: finalListen,
        repairRemedies,
      });
      if (verified && (row.repairs?.length ?? 0) > 0) {
        const last = row.repairs![row.repairs!.length - 1];
        if (last && last.outcome === "re-render-scheduled") {
          last.outcome = "verified";
        }
      }
      row.result = {
        verified,
        master: job.outputRootRelativePath,
        listen: finalListen,
        trackCount: finalPlan?.entries.length ?? 0,
        durationMs: check.durationMs,
        report,
      };
      row.status = verified ? "succeeded" : "failed";
      if (!verified) {
        pushLevelUnverifiedIssue();
        row.issues.push(
          this.issue(
            "OUTPUT_CHECK_FAILED",
            "check",
            "Master checks failed or the required listen deliverable is missing/withheld.",
            "Inspect render:check and render:manifest; retained master is not a verified first-mix success.",
          ),
        );
        if (levelBlocked.length > 0 && (row.loudnessRepairs?.length ?? 0) >= 2) {
          row.issues.push(
            this.issue(
              "LOUDNESS_REPAIR_BUDGET_EXHAUSTED",
              "check",
              `Loudness repair budget exhausted (${row.loudnessRepairs!.length} attempt(s)); the failing joins still measure outside the verification budget.`,
              "Inspect render:check for the failing joins; adjust windows or tracks via plan:update and start a new workflow.",
            ),
          );
        }
      } else row.completedStages.push("check");
    }
    if (this.get(row.id).status !== "cancelled") this.repository.save(row);
  }
}
