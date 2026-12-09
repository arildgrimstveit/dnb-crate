import type {
  RenderJob,
  RenderJobKind,
  RenderJobStatus,
  RenderManifestV1,
  RenderOutputFormat,
  SetPlanV1,
} from "@dnb-crate/domain";
import {
  DEFAULT_RENDER_OUTPUT_FORMAT,
  DomainError,
  RENDER_JOB_LIST_LIMIT_MAX,
} from "@dnb-crate/domain";

import type { SqliteDatabase } from "./db.ts";
import type { FrozenEvidenceRef, FrozenRenderSettings, FrozenTrackEvidence } from "./evidence.ts";
import { nowIso } from "./now-iso.ts";
import { decodeCursor, encodeCursor } from "./pagination.ts";

type JobRow = {
  id: string;
  kind: RenderJobKind;
  set_plan_id: string;
  status: RenderJobStatus;
  progress: number;
  output_format: RenderOutputFormat;
  output_relpath: string | null;
  output_checksum: string | null;
  transition_id: string | null;
  cache_key: string | null;
  params_json: string | null;
  error_code: string | null;
  error_message: string | null;
  retryable: number;
  manifest_json: string | null;
  warnings_json: string;
  progress_message: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
};

export type FrozenRenderRequest = {
  planContentHash: string;
  plan: SetPlanV1;
  evidence: Record<string, FrozenTrackEvidence | FrozenEvidenceRef>;
  settings?: FrozenRenderSettings;
};

export type RenderJobParams = {
  windowMs?: number;
  edgeFadeMs?: number;
  template?: "crossfade" | "phrase_mix" | "bass_swap";
  barCount?: 8 | 16 | 32;
  allowLowConfidence?: boolean;
  allowExcessiveTempo?: boolean;
  allowGridResidual?: boolean;
  allowOverlongDuration?: boolean;
  /** L05: stage the 16-bit listen copy by job ID until checkRender verifies
   * the mix, then promote atomically to the friendly plan-name path. */
  deferListenPublish?: boolean;
  request?: FrozenRenderRequest;
};

export type StoredRenderJob = RenderJob & {
  cacheKey: string | null;
  manifest: RenderManifestV1 | null;
  params: RenderJobParams;
};

function fileNameOf(relPath: string | null): string | null {
  if (!relPath) {
    return null;
  }
  const parts = relPath.split(/[/\\]/);
  return parts[parts.length - 1] ?? relPath;
}

function mapJob(row: JobRow): StoredRenderJob {
  const manifest = row.manifest_json ? (JSON.parse(row.manifest_json) as RenderManifestV1) : null;
  const listenRel = manifest?.listenRootRelativePath ?? null;
  return {
    id: row.id,
    setPlanId: row.set_plan_id,
    kind: row.kind,
    status: row.status,
    progress: row.progress,
    outputFormat: row.output_format,
    outputRootRelativePath: row.output_relpath,
    outputFileName: fileNameOf(row.output_relpath),
    listenRootRelativePath: listenRel,
    listenFileName: fileNameOf(listenRel),
    outputChecksumSha256: row.output_checksum,
    transitionId: row.transition_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    retryable: row.retryable === 1,
    warnings: JSON.parse(row.warnings_json) as string[],
    progressMessage: row.progress_message,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    cacheKey: row.cache_key,
    params: row.params_json ? (JSON.parse(row.params_json) as RenderJobParams) : {},
    manifest,
  };
}

export class RenderJobRepository {
  constructor(private readonly db: SqliteDatabase) {}

  /** L05: persisted verification, separate from job completion. Keyed
   * by render id with the output checksum and measurement policy it was
   * computed under; callers invalidate on any mismatch. */
  getVerification(renderJobId: string): {
    renderJobId: string;
    outputChecksum: string;
    policy: string;
    verdict: unknown;
    checkedAt: string;
  } | null {
    const row = this.db
      .prepare(
        `SELECT render_job_id, output_checksum, policy, verdict_json, checked_at
         FROM render_verification WHERE render_job_id = ?`,
      )
      .get(renderJobId) as
      | {
          render_job_id: string;
          output_checksum: string;
          policy: string;
          verdict_json: string;
          checked_at: string;
        }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      renderJobId: row.render_job_id,
      outputChecksum: row.output_checksum,
      policy: row.policy,
      verdict: JSON.parse(row.verdict_json),
      checkedAt: row.checked_at,
    };
  }

  saveVerification(input: {
    renderJobId: string;
    outputChecksum: string;
    policy: string;
    verdict: unknown;
    checkedAt?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO render_verification (render_job_id, output_checksum, policy, verdict_json, checked_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(render_job_id) DO UPDATE SET
           output_checksum = excluded.output_checksum,
           policy = excluded.policy,
           verdict_json = excluded.verdict_json,
           checked_at = excluded.checked_at`,
      )
      .run(
        input.renderJobId,
        input.outputChecksum,
        input.policy,
        JSON.stringify(input.verdict),
        input.checkedAt ?? nowIso(),
      );
  }

  insertQueued(input: {
    id: string;
    kind: RenderJobKind;
    setPlanId: string;
    transitionId?: string | null;
    cacheKey?: string | null;
    warnings?: string[];
    params?: RenderJobParams;
  }): StoredRenderJob {
    const timestamp = nowIso();
    this.db
      .prepare(
        `INSERT INTO render_jobs (
          id, kind, set_plan_id, status, progress, output_format, transition_id, cache_key,
          params_json, warnings_json, created_at
        ) VALUES (?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.kind,
        input.setPlanId,
        DEFAULT_RENDER_OUTPUT_FORMAT,
        input.transitionId ?? null,
        input.cacheKey ?? null,
        JSON.stringify(input.params ?? {}),
        JSON.stringify(input.warnings ?? []),
        timestamp,
      );
    return this.require(input.id);
  }

  insertSucceededCache(input: {
    id: string;
    kind: RenderJobKind;
    setPlanId: string;
    transitionId: string | null;
    cacheKey: string;
    source: StoredRenderJob;
  }): StoredRenderJob {
    const timestamp = nowIso();
    this.db
      .prepare(
        `INSERT INTO render_jobs (
          id, kind, set_plan_id, status, progress, output_format, output_relpath, output_checksum,
          transition_id, cache_key, manifest_json, warnings_json, progress_message,
          created_at, started_at, completed_at
        ) VALUES (?, ?, ?, 'succeeded', 1, ?, ?, ?, ?, ?, ?, ?, 'cache hit', ?, ?, ?)`,
      )
      .run(
        input.id,
        input.kind,
        input.setPlanId,
        input.source.outputFormat,
        input.source.outputRootRelativePath,
        input.source.outputChecksumSha256,
        input.transitionId,
        input.cacheKey,
        input.source.manifest ? JSON.stringify(input.source.manifest) : null,
        JSON.stringify(["Returned cached preview with the same content hash."]),
        timestamp,
        timestamp,
        timestamp,
      );
    return this.require(input.id);
  }

  findById(id: string): StoredRenderJob | null {
    const row = this.db.prepare("SELECT * FROM render_jobs WHERE id = ?").get(id) as
      JobRow | undefined;
    return row ? mapJob(row) : null;
  }

  require(id: string): StoredRenderJob {
    const job = this.findById(id);
    if (!job) {
      throw new DomainError("RENDER_JOB_NOT_FOUND", `No render job with id ${id}`);
    }
    return job;
  }

  findSucceededByCacheKey(cacheKey: string): StoredRenderJob | null {
    const row = this.db
      .prepare(
        `SELECT * FROM render_jobs
         WHERE cache_key = ? AND status = 'succeeded' AND output_relpath IS NOT NULL
         ORDER BY completed_at DESC LIMIT 1`,
      )
      .get(cacheKey) as JobRow | undefined;
    return row ? mapJob(row) : null;
  }

  claimNextQueued(ownerToken?: string | null): StoredRenderJob | null {
    const row = this.db
      .prepare(
        `SELECT * FROM render_jobs WHERE status = 'queued' ORDER BY created_at ASC, id ASC LIMIT 1`,
      )
      .get() as JobRow | undefined;
    if (!row) {
      return null;
    }
    const started = nowIso();
    const result = this.db
      .prepare(
        `UPDATE render_jobs SET status = 'running', started_at = ?, progress = 0, progress_message = 'starting', claimed_by = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(started, ownerToken ?? null, row.id);
    if (result.changes === 0) {
      return this.claimNextQueued(ownerToken);
    }
    return this.require(row.id);
  }

  updateProgress(id: string, progress: number, message?: string): void {
    this.db
      .prepare(
        `UPDATE render_jobs SET progress = ?, progress_message = COALESCE(?, progress_message) WHERE id = ? AND status = 'running'`,
      )
      .run(Math.max(0, Math.min(1, progress)), message ?? null, id);
  }

  markSucceeded(
    id: string,
    input: {
      outputRelpath: string;
      checksum: string;
      manifest: RenderManifestV1;
      warnings: string[];
    },
    ownerToken?: string | null,
  ): StoredRenderJob {
    // R12 fencing: only the owner that CLAIMED the job may complete it,
    // and only while it is still running. A deposed worker finishing after
    // takeover recovery (status no longer 'running') or after a new owner
    // re-claimed the job (claimed_by differs) must not overwrite recovery
    // state or the winner's artifact.
    const result = this.db
      .prepare(
        `UPDATE render_jobs SET
          status = 'succeeded', progress = 1, output_format = ?, output_relpath = ?,
          output_checksum = ?, manifest_json = ?, warnings_json = ?, progress_message = 'complete',
          error_code = NULL, error_message = NULL, retryable = 0, completed_at = ?
         WHERE id = ? AND status = 'running' AND claimed_by IS ?`,
      )
      .run(
        input.manifest.outputFormat,
        input.outputRelpath,
        input.checksum,
        JSON.stringify(input.manifest),
        JSON.stringify(input.warnings),
        nowIso(),
        id,
        ownerToken ?? null,
      );
    if (result.changes === 0) {
      const current = this.require(id);
      if (current.status === "succeeded") {
        return current;
      }
      throw new DomainError(
        "RENDER_FAILED",
        `Render job ${id} was interrupted or taken over by another worker; result discarded`,
        { retryable: true, details: { jobId: id, status: current.status } },
      );
    }
    return this.require(id);
  }

  markFailed(
    id: string,
    error: { code: string; message: string; retryable: boolean },
    extras?: {
      outputRelpath?: string;
      checksum?: string;
      manifest?: RenderManifestV1;
      warnings?: string[];
    },
    ownerToken?: string | null,
  ): StoredRenderJob {
    // Fenced like markSucceeded (R12): a deposed owner's failure must not
    // overwrite takeover recovery state either. Best-effort — a stale
    // no-op leaves the recovered status in place.
    this.db
      .prepare(
        `UPDATE render_jobs SET
          status = 'failed', error_code = ?, error_message = ?, retryable = ?,
          progress_message = 'failed', completed_at = ?,
          output_relpath = COALESCE(?, output_relpath),
          output_checksum = COALESCE(?, output_checksum),
          manifest_json = COALESCE(?, manifest_json),
          warnings_json = COALESCE(?, warnings_json)
         WHERE id = ? AND status IN ('queued', 'running') AND claimed_by IS ?`,
      )
      .run(
        error.code,
        error.message,
        error.retryable ? 1 : 0,
        nowIso(),
        extras?.outputRelpath ?? null,
        extras?.checksum ?? null,
        extras?.manifest ? JSON.stringify(extras.manifest) : null,
        extras?.warnings ? JSON.stringify(extras.warnings) : null,
        id,
        ownerToken ?? null,
      );
    return this.require(id);
  }

  /** L05: update the persisted manifest (e.g. after promoting a verified
   * staged listen copy to the friendly plan-name path). */
  updateManifest(id: string, manifest: RenderManifestV1): void {
    this.db
      .prepare(`UPDATE render_jobs SET manifest_json = ? WHERE id = ?`)
      .run(JSON.stringify(manifest), id);
  }

  markCancelled(id: string): StoredRenderJob {
    this.db
      .prepare(
        `UPDATE render_jobs SET
          status = 'cancelled', progress_message = 'cancelled',
          error_code = NULL, error_message = 'Cancelled by user', retryable = 0, completed_at = ?
         WHERE id = ? AND status IN ('queued', 'running') AND publish_guard IS NULL`,
      )
      .run(nowIso(), id);
    return this.require(id);
  }

  /** S5: authoritative cross-process claim check — see
   * AnalysisJobRepository.isClaimCurrent. */
  isClaimCurrent(jobId: string, ownerToken: string | null | undefined): boolean {
    if (ownerToken == null) {
      return false;
    }
    const row = this.db
      .prepare(`SELECT status, claimed_by FROM render_jobs WHERE id = ?`)
      .get(jobId) as { status: string; claimed_by: string | null } | undefined;
    return Boolean(row && row.status === "running" && row.claimed_by === ownerToken);
  }

  /**
   * T3 (12 October review) + Q01 (12 October roadmap): ownership-conditioned
   * cross-process publication WITHOUT holding a transaction across the
   * awaited filesystem work. The old BEGIN IMMEDIATE-across-await shape
   * executed unrelated same-connection writes inside the publication
   * transaction and discarded them on rollback (Q01 reproduced), and a
   * same-process cancellation could land inside the open transaction.
   *
   * Protocol (row-level guard, three phases, no awaits inside any
   * transaction):
   *   1. Acquire the guard atomically: a single conditional UPDATE flips
   *      publish_guard to this owner only while the claim is current and no
   *      other guard is held. Competing real writers (cancel, restart
   *      recovery, re-claim) condition on publish_guard IS NULL and can
   *      therefore not depose the publisher between its check and its
   *      rename.
   *   2. Run the publish callback with NO transaction open. Unrelated
   *      writes on the shared connection commit independently and survive
   *      a publication failure.
   *   3. Release the guard conditionally. A guard lost in phase 2 (only
   *      possible via stale-guard recovery long after a crash) means this
   *      publisher is deposed: return false without further writes.
   *
   * Returns true when the claim held and the artifact was published; false
   * when the claim was already lost (nothing is written). The publish
   * callback's errors propagate after the guard is released.
   */
  async publishUnderClaim(
    jobId: string,
    ownerToken: string | null | undefined,
    publish: () => Promise<void>,
  ): Promise<boolean> {
    if (ownerToken == null) {
      return false;
    }
    const guarded = this.db
      .prepare(
        `UPDATE render_jobs SET publish_guard = ?, publish_guard_at = ?
          WHERE id = ? AND status = 'running' AND claimed_by IS ? AND publish_guard IS NULL`,
      )
      .run(ownerToken, nowIso(), jobId, ownerToken);
    if (guarded.changes !== 1) {
      return false;
    }
    try {
      await publish();
    } catch (error) {
      // The artifact did not complete: release the guard so recovery and
      // cancellation can act on the job again. The failed publication must
      // not leave the row permanently guarded.
      this.db
        .prepare(
          `UPDATE render_jobs SET publish_guard = NULL, publish_guard_at = NULL
          WHERE id = ? AND publish_guard = ?`,
        )
        .run(jobId, ownerToken);
      throw error;
    }
    const released = this.db
      .prepare(
        `UPDATE render_jobs SET publish_guard = NULL, publish_guard_at = NULL
        WHERE id = ? AND publish_guard = ?`,
      )
      .run(jobId, ownerToken);
    return released.changes === 1;
  }

  failRunningAsInterrupted(): number {
    // Q01: an orphaned publish_guard means a publisher died mid-publication
    // (the artifact may or may not have landed). Sweep it with the job:
    // restart recovery marks the job interrupted/retryable and clears the
    // guard so a new claim can proceed.
    const result = this.db
      .prepare(
        `UPDATE render_jobs SET
          status = 'failed', error_code = 'RENDER_INTERRUPTED',
          error_message = 'Server restarted while this render was running',
          retryable = 1, progress_message = 'interrupted', completed_at = ?,
          publish_guard = NULL, publish_guard_at = NULL
         WHERE status = 'running'`,
      )
      .run(nowIso());
    return result.changes;
  }

  list(
    options: { limit?: number; cursor?: string; setPlanId?: string; status?: RenderJobStatus } = {},
  ): {
    jobs: StoredRenderJob[];
    nextCursor: string | null;
  } {
    const limit = Math.min(options.limit ?? 20, RENDER_JOB_LIST_LIMIT_MAX);
    const params: unknown[] = [];
    const where: string[] = [];
    if (options.setPlanId) {
      where.push("set_plan_id = ?");
      params.push(options.setPlanId);
    }
    if (options.status) {
      where.push("status = ?");
      params.push(options.status);
    }
    if (options.cursor) {
      const decoded = decodeCursor(options.cursor);
      where.push("(created_at < ? OR (created_at = ? AND id < ?))");
      params.push(decoded.value, decoded.value, decoded.id);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM render_jobs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params, limit + 1) as JobRow[];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      jobs: page.map(mapJob),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({
              sort: "createdAt",
              direction: "desc",
              value: last.created_at,
              id: last.id,
            })
          : null,
    };
  }

  toPublic(job: StoredRenderJob): RenderJob {
    const { cacheKey: _cacheKey, manifest: _manifest, params: _params, ...rest } = job;
    return rest;
  }
}
