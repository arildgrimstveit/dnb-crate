import { stat } from "node:fs/promises";

import {
  DomainError,
  isValidShortTermLufs,
  LOUDNESS_EVIDENCE_POLICY_VERSION,
  assessLoudnessEvidence,
  type Logger,
} from "@dnb-crate/domain";
import {
  measureLoudnessSeries,
  sha256File,
  type FfmpegBinaries,
  type ProcessRunner,
} from "@dnb-crate/audio-renderer";
import type { Ebur128Series } from "@dnb-crate/audio-renderer";

import type { AnalysisRepository } from "../analysis-repository.ts";

/**
 * L02 (19 October loudness investigation): guarantee usable loudness
 * evidence. The incident catalog was DSP 3.13.0-current with ZERO
 * `track_loudness` rows for 642 tracks — the migration created storage
 * but nothing backfilled it, and `dspFreshness` never required a usable
 * loudness row, so every render fell back to integrated whole-track
 * values. This module owns:
 *
 * - `buildMeterIdentity`: the composite meter identity stamped on rows.
 * - `summarizeLoudnessSeries`: the ONE summarizer used by both the full
 *   analysis pass and the loudness-only backfill (finite, above-floor
 *   values only; an empty/failed measurement is never stored as current
 *   evidence; meter provenance is recorded).
 * - `LoudnessBackfiller`: loudness-only FFmpeg jobs that preserve beat
 *   grids and keys, deduplicate concurrent work per track, honor
 *   cancellation, and commit only against the measured source hash.
 */

export function buildMeterIdentity(ffmpegVersion: string | null | undefined): string {
  return `ebur128/peak=true@${ffmpegVersion ?? "unknown"}`;
}

/** Stored-row summary for one measured series. Mirrors the coordinator's
 * Q04 statistics with L02 corrections: numeric-floor values are invalid
 * (not silence-with-value), and meter provenance is recorded. */
export function summarizeLoudnessSeries(
  series: Ebur128Series,
  context: { ffmpegVersion: string | null; sourceDurationMs: number | null; contentHash: string },
) {
  const validShortTerm = series.frames
    .map((frame) => frame.shortTermLufs)
    .filter((value): value is number => isValidShortTermLufs(value))
    .sort((a, b) => a - b);
  const quantile = (q: number): number | null =>
    validShortTerm.length === 0
      ? null
      : Number(
          validShortTerm[
            Math.min(validShortTerm.length - 1, Math.floor(q * validShortTerm.length))
          ]!.toFixed(1),
        );
  return {
    hopMs: series.hopMs,
    sourceIdentity: buildMeterIdentity(context.ffmpegVersion),
    shortTermLufs: series.frames.map((frame) =>
      frame.shortTermLufs == null ? null : Number(frame.shortTermLufs.toFixed(1)),
    ),
    momentaryLufs: series.frames.map((frame) =>
      frame.momentaryLufs == null ? null : Number(frame.momentaryLufs.toFixed(1)),
    ),
    coverage: series.frames.length === 0 ? 0 : validShortTerm.length / series.frames.length,
    medianShortTermLufs: quantile(0.5),
    p10ShortTermLufs: quantile(0.1),
    p90ShortTermLufs: quantile(0.9),
    integratedLufs: series.integratedLufs,
    truePeakDb: series.truePeakDb,
    contentHash: context.contentHash,
    firstFrameMs: series.frames[0]?.timeMs ?? 0,
    sourceDurationMs: context.sourceDurationMs,
    meterVersion: context.ffmpegVersion ?? "unknown",
    measuredAt: new Date().toISOString(),
  };
}

export type LoudnessBackfillOutcome =
  | { trackId: string; status: "measured" }
  | { trackId: string; status: "reused" }
  | { trackId: string; status: "failed"; reason: string };

export type LoudnessBackfillReport = {
  policyVersion: number;
  outcomes: LoudnessBackfillOutcome[];
  measured: string[];
  reused: string[];
  failed: Array<{ trackId: string; reason: string }>;
};

type BackfillTrackRow = {
  id: string;
  filePath: string | null;
  durationMs: number | null;
};

/** Structural dependency set (the coordinator and tests satisfy this). */
export type LoudnessBackfillDeps = {
  runner: ProcessRunner;
  /** Binaries must be present: loudness is an FFmpeg job by definition. */
  binaries: () => Promise<FfmpegBinaries | null>;
  analyses: Pick<AnalysisRepository, "getLoudness" | "saveLoudness">;
  tracks: {
    findById(trackId: string): BackfillTrackRow | null;
  };
  logger: Logger;
  abortSignal?: AbortSignal;
};

export class LoudnessBackfiller {
  /** L02: concurrent dedupe — one in-flight measurement per track across
   * every caller of this backfiller instance. */
  private readonly inFlight = new Map<string, Promise<LoudnessBackfillOutcome>>();

  constructor(private readonly deps: LoudnessBackfillDeps) {}

  ensureTrackLoudness(trackId: string): Promise<LoudnessBackfillOutcome> {
    const existing = this.inFlight.get(trackId);
    if (existing) {
      return existing;
    }
    const task = this.measureOne(trackId).finally(() => {
      this.inFlight.delete(trackId);
    });
    this.inFlight.set(trackId, task);
    return task;
  }

  async run(trackIds: string[]): Promise<LoudnessBackfillReport> {
    const outcomes: LoudnessBackfillOutcome[] = [];
    for (const trackId of trackIds) {
      if (this.deps.abortSignal?.aborted) {
        outcomes.push({ trackId, status: "failed", reason: "cancelled" });
        continue;
      }
      outcomes.push(await this.ensureTrackLoudness(trackId));
    }
    return {
      policyVersion: LOUDNESS_EVIDENCE_POLICY_VERSION,
      outcomes,
      measured: outcomes.filter((o) => o.status === "measured").map((o) => o.trackId),
      reused: outcomes.filter((o) => o.status === "reused").map((o) => o.trackId),
      failed: outcomes
        .filter(
          (o): o is Extract<LoudnessBackfillOutcome, { status: "failed" }> => o.status === "failed",
        )
        .map((o) => ({ trackId: o.trackId, reason: o.reason })),
    };
  }

  private async measureOne(trackId: string): Promise<LoudnessBackfillOutcome> {
    const track = this.deps.tracks.findById(trackId);
    if (!track) {
      return { trackId, status: "failed", reason: "track not found" };
    }
    if (!track.filePath) {
      return { trackId, status: "failed", reason: "track has no source file" };
    }
    const binaries = await this.deps.binaries();
    if (!binaries) {
      return {
        trackId,
        status: "failed",
        reason: "FFmpeg unavailable: loudness evidence requires the ebur128 meter",
      };
    }
    try {
      // Strong identity BEFORE measuring; the row we reuse (if any) is
      // judged against these bytes.
      const beforeHash = await sha256File(track.filePath);
      const stored = this.deps.analyses.getLoudness(trackId);
      const assessment = assessLoudnessEvidence(stored, {
        contentHash: beforeHash,
        meterIdentity: buildMeterIdentity(binaries.ffmpegVersion),
      });
      if (assessment.status === "usable") {
        return { trackId, status: "reused" };
      }
      // LOUDNESS-ONLY job: no PCM decode into the DSP analyzer, no beat
      // grid or key writes — the existing analysis rows stay untouched.
      const series = await measureLoudnessSeries(
        this.deps.runner,
        binaries,
        track.filePath,
        this.deps.abortSignal,
      );
      if (series.frames.length === 0) {
        // A failed FFmpeg exit returns an empty series; it must never
        // become current evidence (and never overwrite a usable row).
        return {
          trackId,
          status: "failed",
          reason: `loudness measurement produced no frames (${assessment.status}: ${assessment.reason})`,
        };
      }
      // Commit only against the MEASURED source hash: re-verify the
      // bytes after the meter pass; if the file changed under us, the
      // measurement describes bytes that no longer exist.
      const afterStat = await stat(track.filePath);
      const afterHash = await sha256File(track.filePath);
      if (afterHash !== beforeHash) {
        return {
          trackId,
          status: "failed",
          reason: "source content changed during measurement; retry",
        };
      }
      const summary = summarizeLoudnessSeries(series, {
        ffmpegVersion: binaries.ffmpegVersion,
        sourceDurationMs:
          track.durationMs && track.durationMs > 0
            ? track.durationMs
            : Math.max(1, Math.round(afterStat.size > 0 ? series.frames.length * series.hopMs : 0)),
        contentHash: afterHash,
      });
      if (summary.medianShortTermLufs == null) {
        return {
          trackId,
          status: "failed",
          reason: "measurement has no valid short-term frames (all silence or below meter floor)",
        };
      }
      this.deps.analyses.saveLoudness(trackId, summary);
      this.deps.logger.debug({ trackId }, "Loudness evidence backfilled");
      return { trackId, status: "measured" };
    } catch (error) {
      if (error instanceof DomainError) {
        return { trackId, status: "failed", reason: error.message };
      }
      if (error instanceof Error && error.name === "AbortError") {
        return { trackId, status: "failed", reason: "cancelled" };
      }
      return {
        trackId,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
