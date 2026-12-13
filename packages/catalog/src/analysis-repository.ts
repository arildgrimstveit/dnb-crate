import {
  buildBeatGridSummary,
  DSP_ANALYZER_NAME,
  resolveBpmHint,
  resolveCanonicalBpm,
  resolveCanonicalKey,
  type SonicDescriptors,
  type SuggestedCue,
  type TimeIndexedLoudness,
  type Track,
  type TrackAnalysis,
  type TrackAnalysisView,
  type TrackSection,
} from "@dnb-crate/domain";

import type { SqliteDatabase } from "./db.ts";
import { dspFreshness } from "./analysis/dsp-identity.ts";

type AnalysisRow = {
  track_id: string;
  analyzer_name: string;
  analyzer_version: string;
  bpm: number | null;
  bpm_confidence: number | null;
  bpm_raw: number | null;
  beat_times_json: string;
  downbeat_times_json: string;
  grid_rejected: number;
  grid_rejection_reason: string | null;
  musical_key: string | null;
  key_confidence: number | null;
  key_mode: "major" | "minor" | null;
  camelot_key: string | null;
  tempo_stability: number | null;
  downbeat_confidence: number | null;
  integrated_lufs: number | null;
  true_peak_db: number | null;
  low_band_energy: number | null;
  mid_band_energy: number | null;
  high_band_energy: number | null;
  waveform_summary_json: string | null;
  beat_anchor_ms: number | null;
  suggested_cues_json: string;
  descriptors_json: string | null;
  engine_runtime_ms: number | null;
  analyzed_at: string;
  grid_source?: string | null;
  reference_bpm?: number | null;
};

export type StoredTrackAnalysis = TrackAnalysis & {
  suggestedCues: SuggestedCue[];
  sections: TrackSection[];
};

function mapAnalysis(row: AnalysisRow, sections: TrackSection[] = []): StoredTrackAnalysis {
  const parsedDescriptors = row.descriptors_json
    ? (JSON.parse(row.descriptors_json) as SonicDescriptors)
    : null;
  return {
    trackId: row.track_id,
    analyzerName: row.analyzer_name,
    analyzerVersion: row.analyzer_version,
    bpm: row.bpm,
    bpmConfidence: row.bpm_confidence,
    bpmRaw: row.bpm_raw,
    beatTimesMs: JSON.parse(row.beat_times_json) as number[],
    downbeatTimesMs: JSON.parse(row.downbeat_times_json) as number[],
    gridRejected: row.grid_rejected === 1,
    gridRejectionReason: row.grid_rejection_reason,
    gridSource:
      row.grid_source === "reference" ||
      row.grid_source === "anchor" ||
      row.grid_source === "analyzed" ||
      row.grid_source === "sidecar"
        ? row.grid_source
        : "analyzed",
    musicalKey: row.musical_key,
    keyConfidence: row.key_confidence,
    keyMode: row.key_mode,
    camelotKey: row.camelot_key,
    keyCandidates: parsedDescriptors?.keyCandidates ?? null,
    tempoStability: row.tempo_stability,
    downbeatConfidence: row.downbeat_confidence,
    integratedLufs: row.integrated_lufs,
    truePeakDb: row.true_peak_db,
    lowBandEnergy: row.low_band_energy,
    midBandEnergy: row.mid_band_energy,
    highBandEnergy: row.high_band_energy,
    waveformSummary: row.waveform_summary_json
      ? (JSON.parse(row.waveform_summary_json) as number[])
      : null,
    beatAnchorMs: row.beat_anchor_ms,
    descriptors: parsedDescriptors,
    engineRuntimeMs: row.engine_runtime_ms,
    analyzedAt: row.analyzed_at,
    referenceBpm: row.reference_bpm ?? null,
    suggestedCues: JSON.parse(row.suggested_cues_json) as SuggestedCue[],
    sections,
  };
}

const PREFERRED_ORDER = ["dnb-crate-dsp", "dnb-crate-envelope"];

export type TrackEvidenceSelection = {
  trackId: string;
  rhythmEngine: string | null;
  structureEngine: string | null;
  keyEngine: string | null;
  selectedAt: string;
  reason: string | null;
};

export type AnalysisStage = {
  state: "pending" | "running" | "succeeded" | "failed" | "skipped";
  fingerprint: string;
  identity: string;
  reason: string | null;
  analyzedAt: string;
  /** Q02 strong content identity: full-file SHA-256 observed at analysis
   * time, with the stat observed beside it. Absent on legacy rows and on
   * stages that do not carry one yet (weak fingerprint contract only). */
  contentHash?: string | null;
  contentSize?: number | null;
  contentMtimeMs?: number | null;
};

export class AnalysisRepository {
  constructor(private readonly db: SqliteDatabase) {}

  getStage(trackId: string, stage: "key" | "dsp"): AnalysisStage | null {
    const row = this.db
      .prepare(
        `SELECT state, fingerprint, identity, reason, analyzed_at AS analyzedAt,
                content_hash AS contentHash, content_size AS contentSize,
                content_mtime_ms AS contentMtimeMs
         FROM analysis_stages WHERE track_id = ? AND stage = ?`,
      )
      .get(trackId, stage);
    return (row as AnalysisStage | undefined) ?? null;
  }

  setStage(trackId: string, stage: "key" | "dsp", value: Omit<AnalysisStage, "analyzedAt">): void {
    this.db
      .prepare(
        `INSERT INTO analysis_stages
           (track_id, stage, state, fingerprint, identity, reason, analyzed_at,
            content_hash, content_size, content_mtime_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(track_id, stage) DO UPDATE SET
         state=excluded.state, fingerprint=excluded.fingerprint,
         identity=excluded.identity, reason=excluded.reason,
         analyzed_at=excluded.analyzed_at,
         content_hash=excluded.content_hash, content_size=excluded.content_size,
         content_mtime_ms=excluded.content_mtime_ms`,
      )
      .run(
        trackId,
        stage,
        value.state,
        value.fingerprint,
        value.identity,
        value.reason,
        new Date().toISOString(),
        value.contentHash ?? null,
        value.contentSize ?? null,
        value.contentMtimeMs ?? null,
      );
  }

  /** Q02: the bytes re-verified as unchanged under a new stat (move/copy):
   * refresh the recorded stat so future freshness checks stay cheap. */
  refreshStageContentStat(
    trackId: string,
    stage: "key" | "dsp",
    size: number,
    mtimeMs: number,
  ): void {
    this.db
      .prepare(
        `UPDATE analysis_stages SET content_size = ?, content_mtime_ms = ?
          WHERE track_id = ? AND stage = ? AND content_hash IS NOT NULL`,
      )
      .run(size, mtimeMs, trackId, stage);
  }

  /** Q04: cached time-indexed loudness on the original stereo signal.
   * Stored with the strong content hash observed at measurement time so
   * freshness checks follow the same identity discipline as DSP stages. */
  saveLoudness(
    trackId: string,
    row: {
      hopMs: number;
      sourceIdentity: string;
      shortTermLufs: Array<number | null>;
      momentaryLufs: Array<number | null>;
      coverage: number;
      medianShortTermLufs: number | null;
      p10ShortTermLufs: number | null;
      p90ShortTermLufs: number | null;
      integratedLufs: number | null;
      truePeakDb: number | null;
      contentHash: string | null;
      /** L02 meter provenance (additive; older writers omit them). */
      firstFrameMs?: number | null;
      sourceDurationMs?: number | null;
      meterVersion?: string | null;
      measuredAt: string;
    },
  ): void {
    this.db
      .prepare(
        `INSERT INTO track_loudness (
           track_id, hop_ms, source_identity, short_term_json, momentary_json,
           coverage, median_short_term_lufs, p10_short_term_lufs, p90_short_term_lufs,
           integrated_lufs, true_peak_db, content_hash, first_frame_ms, source_duration_ms,
           meter_version, measured_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(track_id) DO UPDATE SET
           hop_ms = excluded.hop_ms,
           source_identity = excluded.source_identity,
           short_term_json = excluded.short_term_json,
           momentary_json = excluded.momentary_json,
           coverage = excluded.coverage,
           median_short_term_lufs = excluded.median_short_term_lufs,
           p10_short_term_lufs = excluded.p10_short_term_lufs,
           p90_short_term_lufs = excluded.p90_short_term_lufs,
           integrated_lufs = excluded.integrated_lufs,
           true_peak_db = excluded.true_peak_db,
           content_hash = excluded.content_hash,
           first_frame_ms = excluded.first_frame_ms,
           source_duration_ms = excluded.source_duration_ms,
           meter_version = excluded.meter_version,
           measured_at = excluded.measured_at`,
      )
      .run(
        trackId,
        row.hopMs,
        row.sourceIdentity,
        JSON.stringify(row.shortTermLufs),
        JSON.stringify(row.momentaryLufs),
        row.coverage,
        row.medianShortTermLufs,
        row.p10ShortTermLufs,
        row.p90ShortTermLufs,
        row.integratedLufs,
        row.truePeakDb,
        row.contentHash,
        row.firstFrameMs ?? null,
        row.sourceDurationMs ?? null,
        row.meterVersion ?? null,
        row.measuredAt,
      );
  }

  /** A known DSP hash must match for both the scalar and curve planning reads.
   * Backfill still needs the raw stored row to diagnose stale evidence. */
  private matchesDspContent(trackId: string, contentHash: string | null): boolean {
    const hash = this.getStage(trackId, "dsp")?.contentHash;
    return hash == null || hash === contentHash;
  }

  getPlanningLoudness(trackId: string) {
    const series = this.getLoudness(trackId);
    return series && this.matchesDspContent(trackId, series.contentHash) ? series : null;
  }

  /** P0.4: scalar-only read of the loudness summary — avoids reading and
   * JSON-parsing ~6,000 frame entries per track on every planning run just
   * to read `medianShortTermLufs` and `contentHash`. */
  getLoudnessSummary(trackId: string): {
    medianShortTermLufs: number | null;
    p10ShortTermLufs: number | null;
    p90ShortTermLufs: number | null;
    coverage: number;
    contentHash: string | null;
    sourceIdentity: string;
    meterVersion: string | null;
    measuredAt: string;
  } | null {
    const row = this.db
      .prepare(
        `SELECT coverage, median_short_term_lufs AS medianShortTermLufs,
                p10_short_term_lufs AS p10ShortTermLufs, p90_short_term_lufs AS p90ShortTermLufs,
                content_hash AS contentHash, source_identity AS sourceIdentity,
                meter_version AS meterVersion, measured_at AS measuredAt
         FROM track_loudness WHERE track_id = ?`,
      )
      .get(trackId) as
      | {
          coverage: number;
          medianShortTermLufs: number | null;
          p10ShortTermLufs: number | null;
          p90ShortTermLufs: number | null;
          contentHash: string | null;
          sourceIdentity: string;
          meterVersion: string | null;
          measuredAt: string;
        }
      | undefined;
    return row && this.matchesDspContent(trackId, row.contentHash) ? row : null;
  }

  getLoudness(trackId: string): (TimeIndexedLoudness & { contentHash: string | null }) | null {
    const row = this.db
      .prepare(
        `SELECT hop_ms AS hopMs, source_identity AS sourceIdentity, short_term_json, momentary_json,
                coverage, median_short_term_lufs AS medianShortTermLufs,
                p10_short_term_lufs AS p10ShortTermLufs, p90_short_term_lufs AS p90ShortTermLufs,
                integrated_lufs AS integratedLufs, true_peak_db AS truePeakDb,
                content_hash AS contentHash, first_frame_ms AS firstFrameMs,
                source_duration_ms AS sourceDurationMs, meter_version AS meterVersion,
                measured_at AS measuredAt
         FROM track_loudness WHERE track_id = ?`,
      )
      .get(trackId) as
      | {
          hopMs: number;
          sourceIdentity: string;
          short_term_json: string;
          momentary_json: string;
          coverage: number;
          medianShortTermLufs: number | null;
          p10ShortTermLufs: number | null;
          p90ShortTermLufs: number | null;
          integratedLufs: number | null;
          truePeakDb: number | null;
          contentHash: string | null;
          firstFrameMs: number | null;
          sourceDurationMs: number | null;
          meterVersion: string | null;
          measuredAt: string;
        }
      | undefined;
    if (!row) {
      return null;
    }
    const shortTermLufs = JSON.parse(row.short_term_json) as Array<number | null>;
    const momentaryLufs = JSON.parse(row.momentary_json) as Array<number | null>;
    return {
      schemaVersion: 1,
      units: "LUFS" as const,
      hopMs: row.hopMs,
      sourceIdentity: row.sourceIdentity,
      frameCount: shortTermLufs.length,
      shortTermLufs,
      momentaryLufs,
      coverage: row.coverage,
      medianShortTermLufs: row.medianShortTermLufs,
      p10ShortTermLufs: row.p10ShortTermLufs,
      p90ShortTermLufs: row.p90ShortTermLufs,
      integratedLufs: row.integratedLufs,
      truePeakDb: row.truePeakDb,
      contentHash: row.contentHash,
      ...(row.firstFrameMs != null ? { firstFrameMs: row.firstFrameMs } : {}),
      ...(row.sourceDurationMs != null ? { sourceDurationMs: row.sourceDurationMs } : {}),
      ...(row.meterVersion != null ? { meterVersion: row.meterVersion } : {}),
      measuredAt: row.measuredAt,
    };
  }

  listByTrackId(trackId: string): StoredTrackAnalysis[] {
    const rows = this.db
      .prepare("SELECT * FROM track_analyses WHERE track_id = ?")
      .all(trackId) as AnalysisRow[];
    return rows.map((row) => mapAnalysis(row, this.listSections(trackId, row.analyzer_name)));
  }

  findByTrackId(trackId: string, engine?: string): StoredTrackAnalysis | null {
    if (engine) {
      const row = this.db
        .prepare("SELECT * FROM track_analyses WHERE track_id = ? AND analyzer_name = ?")
        .get(trackId, engine) as AnalysisRow | undefined;
      return row ? mapAnalysis(row, this.listSections(trackId, engine)) : null;
    }
    const all = this.listByTrackId(trackId);
    if (all.length === 0) {
      return null;
    }
    const selected = this.getSelection(trackId)?.rhythmEngine;
    if (selected) {
      const match = all.find((row) => row.analyzerName === selected);
      if (match) {
        return match;
      }
    }
    const ranked = [...all].sort((a, b) => {
      const ai = PREFERRED_ORDER.indexOf(a.analyzerName);
      const bi = PREFERRED_ORDER.indexOf(b.analyzerName);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });
    return ranked[0] ?? null;
  }

  getSelection(trackId: string): TrackEvidenceSelection | null {
    const row = this.db
      .prepare(
        `SELECT track_id, rhythm_engine, structure_engine, key_engine, selected_at, reason
         FROM track_evidence_selection WHERE track_id = ?`,
      )
      .get(trackId) as
      | {
          track_id: string;
          rhythm_engine: string | null;
          structure_engine: string | null;
          key_engine: string | null;
          selected_at: string;
          reason: string | null;
        }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      trackId: row.track_id,
      rhythmEngine: row.rhythm_engine,
      structureEngine: row.structure_engine,
      keyEngine: row.key_engine,
      selectedAt: row.selected_at,
      reason: row.reason,
    };
  }

  setSelection(
    trackId: string,
    input: {
      rhythmEngine?: string | null;
      structureEngine?: string | null;
      keyEngine?: string | null;
      reason?: string;
    },
  ): TrackEvidenceSelection {
    const existing = this.getSelection(trackId);
    const next = {
      rhythmEngine:
        input.rhythmEngine === undefined ? (existing?.rhythmEngine ?? null) : input.rhythmEngine,
      structureEngine:
        input.structureEngine === undefined
          ? (existing?.structureEngine ?? null)
          : input.structureEngine,
      keyEngine: input.keyEngine === undefined ? (existing?.keyEngine ?? null) : input.keyEngine,
      selectedAt: new Date().toISOString(),
      reason: input.reason ?? existing?.reason ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO track_evidence_selection (
          track_id, rhythm_engine, structure_engine, key_engine, selected_at, reason
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(track_id) DO UPDATE SET
          rhythm_engine = excluded.rhythm_engine,
          structure_engine = excluded.structure_engine,
          key_engine = excluded.key_engine,
          selected_at = excluded.selected_at,
          reason = excluded.reason`,
      )
      .run(
        trackId,
        next.rhythmEngine,
        next.structureEngine,
        next.keyEngine,
        next.selectedAt,
        next.reason,
      );
    return this.getSelection(trackId)!;
  }

  findKeyAnalysis(trackId: string): StoredTrackAnalysis | null {
    const selected = this.getSelection(trackId)?.keyEngine;
    if (selected) {
      const row = this.findByTrackId(trackId, selected);
      if (selected === "keyfinder" && row) {
        const stage = this.getStage(trackId, "key");
        const track = this.db
          .prepare("SELECT file_fingerprint FROM tracks WHERE id=?")
          .get(trackId) as { file_fingerprint: string } | undefined;
        if (
          stage &&
          (stage.state !== "succeeded" || stage.fingerprint !== track?.file_fingerprint)
        ) {
          return {
            ...row,
            musicalKey: null,
            keyConfidence: null,
            camelotKey: null,
            keyCandidates: null,
          };
        }
      }
      return row;
    }
    return this.findByTrackId(trackId);
  }

  listSections(trackId: string, analyzerName: string): TrackSection[] {
    const rows = this.db
      .prepare(
        `SELECT type, start_ms, end_ms, start_bar, end_bar, confidence, energy
         FROM track_sections WHERE track_id = ? AND analyzer_name = ?
         ORDER BY start_ms ASC`,
      )
      .all(trackId, analyzerName) as Array<{
      type: TrackSection["type"];
      start_ms: number;
      end_ms: number;
      start_bar: number | null;
      end_bar: number | null;
      confidence: number;
      energy: number;
    }>;
    return rows.map((row) => ({
      type: row.type,
      startMs: row.start_ms,
      endMs: row.end_ms,
      startBar: row.start_bar,
      endBar: row.end_bar,
      confidence: row.confidence,
      sectionEnergy: row.energy,
    }));
  }

  replaceSections(trackId: string, analyzerName: string, sections: TrackSection[]): void {
    const run = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM track_sections WHERE track_id = ? AND analyzer_name = ?")
        .run(trackId, analyzerName);
      const stmt = this.db.prepare(
        `INSERT INTO track_sections (
          id, track_id, analyzer_name, type, start_ms, end_ms, start_bar, end_bar, confidence, energy
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const section of sections) {
        stmt.run(
          crypto.randomUUID(),
          trackId,
          analyzerName,
          section.type,
          Math.round(section.startMs),
          Math.round(section.endMs),
          section.startBar,
          section.endBar,
          section.confidence,
          section.sectionEnergy,
        );
      }
    });
    run();
  }

  upsert(analysis: StoredTrackAnalysis): StoredTrackAnalysis {
    // Row + sections are written atomically: a crash between them must not
    // leave an analysis row without its sections.
    const run = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO track_analyses (
            track_id, analyzer_name, analyzer_version, bpm, bpm_confidence, bpm_raw,
            beat_times_json, downbeat_times_json, grid_rejected, grid_rejection_reason, grid_source,
            musical_key, key_confidence, key_mode, camelot_key, tempo_stability, downbeat_confidence,
            integrated_lufs, true_peak_db, low_band_energy, mid_band_energy, high_band_energy,
            waveform_summary_json, beat_anchor_ms, suggested_cues_json, descriptors_json,
            engine_runtime_ms, analyzed_at, reference_bpm
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(track_id, analyzer_name) DO UPDATE SET
            analyzer_version = excluded.analyzer_version,
            bpm = excluded.bpm,
            bpm_confidence = excluded.bpm_confidence,
            bpm_raw = excluded.bpm_raw,
            beat_times_json = excluded.beat_times_json,
            downbeat_times_json = excluded.downbeat_times_json,
            grid_rejected = excluded.grid_rejected,
            grid_rejection_reason = excluded.grid_rejection_reason,
            grid_source = excluded.grid_source,
            musical_key = excluded.musical_key,
            key_confidence = excluded.key_confidence,
            key_mode = excluded.key_mode,
            camelot_key = excluded.camelot_key,
            tempo_stability = excluded.tempo_stability,
            downbeat_confidence = excluded.downbeat_confidence,
            integrated_lufs = excluded.integrated_lufs,
            true_peak_db = excluded.true_peak_db,
            low_band_energy = excluded.low_band_energy,
            mid_band_energy = excluded.mid_band_energy,
            high_band_energy = excluded.high_band_energy,
            waveform_summary_json = excluded.waveform_summary_json,
            beat_anchor_ms = excluded.beat_anchor_ms,
            suggested_cues_json = excluded.suggested_cues_json,
            descriptors_json = excluded.descriptors_json,
            engine_runtime_ms = excluded.engine_runtime_ms,
            analyzed_at = excluded.analyzed_at,
            reference_bpm = excluded.reference_bpm`,
        )
        .run(
          analysis.trackId,
          analysis.analyzerName,
          analysis.analyzerVersion,
          analysis.bpm,
          analysis.bpmConfidence,
          analysis.bpmRaw,
          JSON.stringify(analysis.beatTimesMs),
          JSON.stringify(analysis.downbeatTimesMs),
          analysis.gridRejected ? 1 : 0,
          analysis.gridRejectionReason,
          analysis.gridSource ?? "analyzed",
          analysis.musicalKey,
          analysis.keyConfidence,
          analysis.keyMode,
          analysis.camelotKey,
          analysis.tempoStability,
          analysis.downbeatConfidence,
          analysis.integratedLufs,
          analysis.truePeakDb,
          analysis.lowBandEnergy,
          analysis.midBandEnergy,
          analysis.highBandEnergy,
          analysis.waveformSummary ? JSON.stringify(analysis.waveformSummary) : null,
          analysis.beatAnchorMs,
          JSON.stringify(analysis.suggestedCues),
          analysis.descriptors ? JSON.stringify(analysis.descriptors) : null,
          analysis.engineRuntimeMs,
          analysis.analyzedAt,
          analysis.referenceBpm ?? null,
        );
      this.replaceSections(analysis.trackId, analysis.analyzerName, analysis.sections ?? []);
    });
    run();
    return this.findByTrackId(analysis.trackId, analysis.analyzerName)!;
  }

  getBeatAnchorMs(trackId: string): number | null {
    const row = this.db
      .prepare("SELECT position_ms FROM beat_anchors WHERE track_id = ?")
      .get(trackId) as { position_ms: number } | undefined;
    return row?.position_ms ?? null;
  }

  upsertBeatAnchor(trackId: string, positionMs: number): void {
    this.db
      .prepare(
        `INSERT INTO beat_anchors (track_id, position_ms, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(track_id) DO UPDATE SET position_ms = excluded.position_ms, updated_at = excluded.updated_at`,
      )
      .run(trackId, positionMs, new Date().toISOString());
  }

  toView(track: Track, analysis: StoredTrackAnalysis | null): TrackAnalysisView | null {
    if (!analysis) {
      return null;
    }
    const bpm = resolveCanonicalBpm(track, analysis);
    const keyAnalysis = this.findKeyAnalysis(track.id) ?? analysis;
    const key = resolveCanonicalKey(track, keyAnalysis);
    const availableEngines = this.listByTrackId(track.id).map((row) => row.analyzerName);
    const hint = resolveBpmHint(analysis);
    const keyCandidates =
      analysis.descriptors?.keyCandidates ??
      [analysis.musicalKey, analysis.keyCandidates?.[1]].filter((value): value is string =>
        Boolean(value),
      );
    return {
      ...analysis,
      keyCandidates: keyCandidates.length > 0 ? keyCandidates.slice(0, 2) : null,
      canonicalBpm: bpm.bpm,
      canonicalBpmSource: bpm.source,
      canonicalKey: key.musicalKey,
      canonicalKeySource: key.source,
      sections: analysis.sections ?? [],
      availableEngines: availableEngines.length > 0 ? availableEngines : [analysis.analyzerName],
      gridSummary: buildBeatGridSummary(analysis),
      bpmHint: hint.bpm,
      bpmHintConfidence: hint.confidence,
    };
  }

  listIdsForScope(
    scope: "unanalyzed" | "stale" | "all",
    freshness: { bpmMin?: number | null; bpmMax?: number | null } = {},
  ): string[] {
    if (scope === "all") {
      return (
        this.db.prepare("SELECT id FROM tracks WHERE file_missing = 0").all() as { id: string }[]
      ).map((row) => row.id);
    }
    if (scope === "unanalyzed") {
      return (
        this.db
          .prepare("SELECT id FROM tracks WHERE file_missing = 0 AND analysis_status != 'complete'")
          .all() as { id: string }[]
      ).map((row) => row.id);
    }
    // One freshness contract (dspFreshness, R10) — the same decision the
    // coordinator and the first-mix workflow apply: analyzer version, track
    // analysis status (pending or failed re-analyzes), reference lock, and
    // the versioned input identity from configured tempo bounds plus the
    // CURRENT beat anchor. Legacy rows without a stage record are current
    // only when the track row itself completed with this analyzer version.
    const rows = this.db
      .prepare(
        `SELECT t.id, t.analysis_status, t.bpm, t.bpm_source, t.file_fingerprint,
                a.analyzer_version, a.reference_bpm,
                s.state AS stage_state, s.fingerprint AS stage_fingerprint, s.identity AS stage_identity,
                b.position_ms AS beat_anchor_ms
         FROM tracks t
         LEFT JOIN track_analyses a
           ON a.track_id = t.id AND a.analyzer_name = ?
         LEFT JOIN analysis_stages s
           ON s.track_id = t.id AND s.stage = 'dsp'
         LEFT JOIN beat_anchors b
           ON b.track_id = t.id
         WHERE t.file_missing = 0`,
      )
      .all(DSP_ANALYZER_NAME) as Array<{
      id: string;
      analysis_status: string;
      bpm: number | null;
      bpm_source: string | null;
      file_fingerprint: string | null;
      analyzer_version: string | null;
      reference_bpm: number | null;
      stage_state: string | null;
      stage_fingerprint: string | null;
      stage_identity: string | null;
      beat_anchor_ms: number | null;
    }>;
    return rows
      .filter((row) => {
        if (row.analyzer_version === null) {
          return true;
        }
        return !dspFreshness({
          hasAnalysisRow: true,
          analyzerVersion: row.analyzer_version,
          analysisStatus: row.analysis_status,
          fileFingerprint: row.file_fingerprint,
          stageState: row.stage_state,
          stageFingerprint: row.stage_fingerprint,
          stageIdentity: row.stage_identity,
          referenceBpm: row.reference_bpm,
          trackBpm: row.bpm,
          trackBpmSource: row.bpm_source,
          beatAnchorMs: row.beat_anchor_ms,
          bpmMin: freshness.bpmMin,
          bpmMax: freshness.bpmMax,
        }).current;
      })
      .map((row) => row.id);
  }
}
