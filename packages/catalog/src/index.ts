import type { AppConfig, Logger } from "@dnb-crate/domain";
import { silentLogger } from "@dnb-crate/domain";
import {
  createFakeFfmpegRunner,
  createNodeProcessRunner,
  resolveRubberbandCli,
  type ProcessRunner,
} from "@dnb-crate/audio-renderer";

import { AnalysisCoordinator } from "./analysis/coordinator.ts";
import { AnalysisJobRepository } from "./analysis-job-repository.ts";
import { AnalysisRepository } from "./analysis-repository.ts";
import { openDatabase, type SqliteDatabase } from "./db.ts";
import { EnrichmentCoordinator } from "./enrichment/coordinator.ts";
import type { HttpClient } from "./enrichment/http-client.ts";
import { EnrichmentJobRepository } from "./enrichment-job-repository.ts";
import { EnrichmentRepository } from "./enrichment-repository.ts";
import { TrackRepository } from "./repository.ts";
import { FeedbackRepository } from "./feedback-repository.ts";
import { HourFeedbackRepository } from "./hour-feedback-repository.ts";
import { ApprovedRecipeRepository } from "./approved-recipe-repository.ts";
import { CatalogService } from "./service.ts";
import { RenderJobRepository } from "./render-job-repository.ts";
import { RenderCoordinator } from "./render/coordinator.ts";
import { sweepStaleRenderTemps } from "./render/temp-sweep.ts";
import { SetPlanRepository } from "./set-plan-repository.ts";
import { MixWorkflowCoordinator } from "./mix-workflow.ts";
import { MixWorkflowRepository } from "./mix-workflow-repository.ts";
import { PreflightService } from "./preflight.ts";
import { WorkerOwner } from "./worker-owner.ts";
export { hasLiveWorker, WorkerOwner } from "./worker-owner.ts";
export {
  analysisForTimeline,
  resolveTrackEvidence,
  type ResolvedTrackEvidence,
} from "./evidence.ts";

export type CatalogRuntimeOptions = {
  /** Do not recover or start background jobs for planning/reporting commands. */
  passive?: boolean;
  processRunner?: ProcessRunner;
  /** When true, skip FFmpeg detection at startup by injecting the in-process fake. */
  useFakeFfmpeg?: boolean;
  /** Override the Rubber Band CLI frozen into queued jobs. */
  rubberbandCliPath?: string | null;
  http?: HttpClient;
  enrichmentIntervals?: {
    musicbrainz?: number;
    deezer?: number;
    acoustid?: number;
  };
};

export function createCatalogRuntime(
  config: AppConfig,
  logger: Logger = silentLogger,
  options: CatalogRuntimeOptions = {},
): {
  db: SqliteDatabase;
  repository: TrackRepository;
  service: CatalogService;
  renderJobs: RenderJobRepository;
  setPlans: SetPlanRepository;
  analyses: AnalysisRepository;
  analysisJobs: AnalysisJobRepository;
  workflows: MixWorkflowCoordinator;
  close: () => Promise<void>;
} {
  const db = openDatabase(config.databasePath);
  const repository = new TrackRepository(db);
  const setPlans = new SetPlanRepository(db);
  const renderJobs = new RenderJobRepository(db);
  const analyses = new AnalysisRepository(db);
  const analysisJobs = new AnalysisJobRepository(db);
  const runner =
    options.processRunner ??
    (options.useFakeFfmpeg
      ? createFakeFfmpegRunner({ probeDurationSec: 15 })
      : createNodeProcessRunner());
  const renders = new RenderCoordinator(
    config,
    repository,
    setPlans,
    renderJobs,
    analyses,
    runner,
    logger,
    options.rubberbandCliPath !== undefined
      ? options.rubberbandCliPath
      : options.useFakeFfmpeg || options.processRunner
        ? null
        : resolveRubberbandCli(config.rubberbandPath),
  );
  renders.refreshNativeDependencies = !options.processRunner && !options.useFakeFfmpeg;
  const analysis = new AnalysisCoordinator(
    config,
    repository,
    analyses,
    analysisJobs,
    runner,
    logger,
  );
  const enrichments = new EnrichmentRepository(db);
  const enrichmentJobs = new EnrichmentJobRepository(db);
  const enrichment = new EnrichmentCoordinator(
    config,
    repository,
    enrichments,
    enrichmentJobs,
    analyses,
    runner,
    logger,
    {
      http: options.http,
      intervals: options.enrichmentIntervals,
    },
  );
  const owner = new WorkerOwner(db);
  let ownsWorker = false;
  let closing: Promise<void> | undefined;
  const canRun = () => ownsWorker && !closing;
  // R12 claim tokens: valid while ownership is held, including for in-flight
  // jobs finishing during close() — owner.release() only runs after every
  // coordinator has settled, so completions during closing are legitimate
  // under the still-held token. Deposal (heartbeat loss) clears it.
  const ownerClaimToken = () => (ownsWorker ? owner.currentToken() : null);
  renders.canRun = canRun;
  renders.ownerToken = ownerClaimToken;
  analysis.canRun = canRun;
  analysis.ownerToken = ownerClaimToken;
  enrichment.canRun = canRun;
  enrichment.ownerToken = ownerClaimToken;
  const feedback = new FeedbackRepository(db);
  const recipes = new ApprovedRecipeRepository(db);
  const service = new CatalogService(
    config,
    repository,
    setPlans,
    renders,
    analysis,
    analyses,
    enrichment,
    feedback,
    recipes,
    logger,
    new HourFeedbackRepository(db),
  );
  const workflows = new MixWorkflowCoordinator(
    config,
    new MixWorkflowRepository(db),
    service,
    repository,
    analyses,
    analysisJobs,
    analysis,
    renderJobs,
    new PreflightService(config, runner),
  );
  workflows.canRun = canRun;
  service.workflows = workflows;
  renders.validateFullPlan = (plan, options) => service.assertPlanReadyForRender(plan, options);
  const pump = () => {
    if (!ownsWorker) {
      if (!owner.acquire()) return;
      ownsWorker = true;
      renders.recoverInterrupted();
      analysis.recoverInterrupted();
      enrichment.recoverInterrupted();
      // A previous owner may have been hard-killed mid-render; its working
      // files are stale now that this runtime owns the catalog.
      void sweepStaleRenderTemps(config.outputRoot, { logger }).catch(() => undefined);
    } else if (!owner.heartbeat()) {
      // Fenced out by a takeover (stale heartbeat while this process was
      // busy): stop claiming or completing further work immediately. The
      // next tick re-evaluates acquisition; recovery of interrupted jobs is
      // the new owner's responsibility.
      ownsWorker = false;
      return;
    }
    workflows.kick();
    renders.kick();
    analysis.kick();
    enrichment.kick();
  };
  // Pick up work submitted by another CLI/MCP runtime, and take over after an owner exits.
  let timer: ReturnType<typeof setInterval> | undefined;
  if (!options.passive) {
    pump();
    timer = setInterval(() => {
      try {
        pump();
      } catch (error) {
        logger.error({ err: error }, "Worker polling failed");
      }
    }, 250);
    timer.unref();
  }
  return {
    db,
    repository,
    service,
    renderJobs,
    setPlans,
    analyses,
    analysisJobs,
    workflows,
    close: () => {
      if (closing) return closing;
      clearInterval(timer);
      closing = Promise.all([
        workflows.stop(),
        renders.stop(),
        analysis.stop(),
        enrichment.stop(),
      ]).then(() => {
        owner.release();
        ownsWorker = false;
        db.close();
      });
      return closing;
    },
  };
}

export { openDatabase } from "./db.ts";
export { runMigrations } from "./migrate.ts";
export { TrackRepository } from "./repository.ts";
export { CatalogService } from "./service.ts";
export type CatalogRuntime = ReturnType<typeof createCatalogRuntime>;
export type { RenderCheckResult, RenderCheckJoin } from "./render/coordinator.ts";
export { diagnoseOverlapAudio, diagnoseRenderedMix } from "./render/audio-diagnostics.ts";
export {
  buildFinalMixReport,
  formatFinalMixReportText,
  type FinalMixReport,
} from "./render/mix-report.ts";
export { proposeJoinRepair, type JoinRepairProposal } from "./planning/join-repair.ts";
export {
  evaluateDurationError,
  freezeJoinEvidence,
  fullRenderDurationFailure,
  storedGridFromEvidence,
  storedGridResidualMs,
} from "./render/check-metrics.ts";
export { SetPlanRepository } from "./set-plan-repository.ts";
export { RenderJobRepository } from "./render-job-repository.ts";
export { AnalysisRepository } from "./analysis-repository.ts";
export { FeedbackRepository } from "./feedback-repository.ts";
export { ApprovedRecipeRepository } from "./approved-recipe-repository.ts";
export { AnalysisJobRepository } from "./analysis-job-repository.ts";
export { draftSetPlan } from "./planning/planner.ts";
export {
  normalizePlanForComparison,
  planFingerprint,
  type NormalizedPlanForComparison,
} from "./planning/plan-fingerprint.ts";
export { validateSetPlan } from "./planning/validate.ts";
export { reportSetPlanQuality } from "./planning/quality.ts";
export { planTransition, validateTransition } from "./planning/transition-planner.ts";
export { walkLibrary } from "./scanner.ts";
export { isPathInsideRoot, isPathInsideAnyRoot, relativeToRoots } from "./paths.ts";
export { fingerprintFile } from "./fingerprint.ts";
export { extractAudioMetadata } from "./metadata.ts";
export { EnrichmentCoordinator } from "./enrichment/coordinator.ts";
export {
  createFakeHttpClient,
  createFetchHttpClient,
  redactUrl,
} from "./enrichment/http-client.ts";
export { RateLimiter } from "./enrichment/rate-limiter.ts";
export { pickBestMatch, scoreMatch } from "./enrichment/matcher.ts";
export {
  buildDnbFixtureWav,
  buildLevelStepWav,
  buildSineWav,
  writeSineWav,
  type LevelStepWavOptions,
  type WavFixtureOptions,
} from "./wav-fixture.ts";
export { buildClickTrackPcm, encodeMonoWav } from "@dnb-crate/audio-analysis";
