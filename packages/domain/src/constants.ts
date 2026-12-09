export const APP_NAME = "dnb-crate-mcp";
export const APP_VERSION = "0.5.0";
export const RENDERER_VERSION = "6.14.2";
/** DSP identity mixed into the preview cache; bump when the audio graph changes. */
export const AUDIO_ENGINE_ID = "float-r3-lr4-join-v4";
/** Stored label for the only join engine: continuity windows, supported sequential, timing v2. */
export const DJ_HANDOFF_POLICY = "dj-continuity-v1" as const;
export const DEFAULT_RENDER_OUTPUT_FORMAT = "flac" as const;
export const DEFAULT_RENDER_OUTPUT_EXTENSION = ".flac";
export const DSP_ANALYZER_NAME = "dnb-crate-dsp";
export const DSP_ANALYZER_VERSION = "3.14.0";
export const ANALYSIS_ENGINE_IDS = ["dnb-crate-dsp"] as const;
export const DEFAULT_ANALYSIS_ENGINE = "dnb-crate-dsp" as const;
export const ANALYSIS_SAMPLE_RATE_HZ = 22_050;

export const DEFAULT_SUPPORTED_EXTENSIONS = [
  ".wav",
  ".flac",
  ".mp3",
  ".m4a",
  ".ogg",
  ".oga",
  ".opus",
  ".aiff",
  ".aif",
] as const;

export const SEARCH_LIMIT_MAX = 50;
export const SEARCH_LIMIT_DEFAULT = 20;
export const RESOURCE_LIST_LIMIT = 100;
export const SCAN_WARNING_LIMIT = 50;
export const FINGERPRINT_WINDOW_BYTES = 64 * 1024;

export const DEFAULT_TARGET_DURATION_MS = 60 * 60 * 1000;
export const MIN_TARGET_DURATION_MS = 60_000;
export const MAX_TARGET_DURATION_MS = 8 * 60 * 60 * 1000;
export const DEFAULT_TRANSITION_OVERLAP_MS = 30_000;
export const SHORT_CROSSFADE_MS = 8_000;
export const MIN_PLAYABLE_DURATION_MS = 90_000;
export const DURATION_TOLERANCE_MS = 90_000;
export const DURATION_QUALITY_WINDOW_MS = 5 * 60 * 1000;

/** W4.5 (Decision D1): duration target tolerance scaled to the requested
 * mix length — 30 s for 15 min, 45 s for 30 min, 90 s for an hour. */
export function durationToleranceMs(targetDurationMs: number): number {
  return Math.max(30_000, Math.min(DURATION_TOLERANCE_MS, Math.round(targetDurationMs * 0.025)));
}

/** W4.5 (Decision D1): quality readiness window scaled to the requested
 * mix length — 75 s for 15 min, 150 s for 30 min, 300 s for an hour. */
export function durationQualityWindowMs(targetDurationMs: number): number {
  return Math.max(60_000, Math.min(DURATION_QUALITY_WINDOW_MS, Math.round(targetDurationMs / 12)));
}

/** W4.4: named energy arc presets for CLI `--energy` and quick briefs. */
export const ENERGY_ARC_PRESETS = {
  steady: [
    { atFraction: 0, targetEnergy: 6 },
    { atFraction: 1, targetEnergy: 6 },
  ],
  build: [
    { atFraction: 0, targetEnergy: 4 },
    { atFraction: 1, targetEnergy: 9 },
  ],
  peak: [
    { atFraction: 0, targetEnergy: 6 },
    { atFraction: 0.65, targetEnergy: 9 },
    { atFraction: 1, targetEnergy: 7 },
  ],
  wave: [
    { atFraction: 0, targetEnergy: 4 },
    { atFraction: 0.4, targetEnergy: 8 },
    { atFraction: 0.7, targetEnergy: 5 },
    { atFraction: 1, targetEnergy: 8 },
  ],
} as const;

export function resolveTargetDurationMs(input: {
  targetDurationMs?: number;
  targetDurationMinutes?: number;
}): number {
  if (input.targetDurationMinutes != null) {
    return input.targetDurationMinutes * 60_000;
  }
  return input.targetDurationMs ?? DEFAULT_TARGET_DURATION_MS;
}
export const DEFAULT_ARTIST_REPEAT_SPACING = 1;
export const MAX_BPM_JUMP = 6;
export const MAX_CAMELOT_DISTANCE_OK = 2;
export const MAX_ENERGY_DEVIATION = 2;
export const SET_PLAN_LIST_LIMIT_MAX = 50;
export const COMPATIBLE_TRACKS_LIMIT_MAX = 50;
export const PLANNER_CANDIDATE_CAP = 500;
/**
 * Owner-validated during the 2026-10 listening sessions: every track retired
 * as unmixable measured below this tempo stability (or flamed both of its
 * joins) while stored-grid residuals stayed clean. The drifting grid is
 * audible even when the stored beat labels agree on paper.
 */
export const PLANNER_MIN_TEMPO_STABILITY = 0.6;
/**
 * Energy-death signature (2026-10 listening sessions): an aligned join whose
 * outgoing fade rides a dying breakdown/outro while the incoming never
 * co-carries the drums. Bad joins measured valley ≥ 3.69 with coexist ≤ 8;
 * every owner-approved join measured valley ≤ 2.90 or coexist ≥ 10.
 */
export const JOIN_DEATH_VALLEY_BARS = 3.5;
export const JOIN_DEATH_COEXISTENCE_BARS = 9;

export const DEFAULT_SCORE_WEIGHTS = {
  mood: 8,
  subgenre: 8,
  energy: 12,
  bpm: 12,
  harmonic: 10,
  rating: 6,
  preferredArtist: 8,
  exploration: 4,
  repeatedArtist: 20,
  recentlyUsed: 8,
  missingMetadata: 10,
  structure: 6,
  joinLevel: 6,
  joinStructure: 8,
  joinAligned: 10,
  joinHarmonic: 8,
  joinMood: 7,
  genrePrior: 4,
  feedback: 6,
} as const;

export const MIN_KEY_CONFIDENCE = 0.5;
export const PLANNER_POOL_MIN_TRACKS = 12;
export const PLANNER_POOL_RELAX_FACTOR = 3;
/** Selection-loop tuning. Documented in docs/scoring.md; changing any of these
 * changes plan output for existing briefs (they are part of determinism). */
export const PLANNER_SHORTLIST_SIZE = 12;
export const PLANNER_LOOKAHEAD_CONTINUATIONS = 8;
export const PLANNER_LOOKAHEAD_WEIGHT = 0.35;
export const PLANNER_MIN_POOL_ESTIMATE = 16;
export const PLANNER_OPENER_ATTEMPTS = 3;
export const VARIETY_REPEATED_TRACK_COST = 8;
export const VARIETY_REPEATED_PAIR_COST = 4;
/** How many of the most recent plans feed the automatic variety history
 * when a brief doesn't name explicit reference plans. Without this, every
 * name+seed mix plans against zero history and the highest-scoring
 * tracks (the "honor roll") fill every set — measured October 2026:
 * Pendulum appeared in 16/16 recent plans, 178 of 252 library artists
 * in none. */
export const VARIETY_RECENT_PLAN_WINDOW = 6;
/** A plan must have at least this many entries to qualify as variety
 * history (F8/R7): short drafts and experiments do not represent what the
 * owner actually listened to. Applied in SQL BEFORE the scan window so a
 * run of drafts cannot hide older qualifying history. */
export const VARIETY_HISTORY_MIN_ENTRIES = 8;
/** How deep the automatic variety history looks through ELIGIBLE plans
 * (F8/R7): the eligibility filter (VARIETY_HISTORY_MIN_ENTRIES) runs in
 * the query itself, then the most recent VARIETY_RECENT_PLAN_WINDOW of
 * those qualifying plans feed the history. */
export const VARIETY_AUTO_HISTORY_SCAN = 64;
/** Per-plan penalty for an artist already heard in the recent-plan
 * history. Track-level penalties alone just rotate through a prolific
 * artist's catalog (Pendulum: 26 tracks); this pushes selection toward
 * artists not recently heard while keeping them pickable when they
 * genuinely fit best. */
export const VARIETY_RECENT_ARTIST_COST = 2;
/** Groove-compatibility scoring weight: how strongly the planner avoids
 * pairing tracks whose drum patterns fight. Calibrated on the 544-track
 * library: catches the "galloping" joins (Out of Time→Deep Space scores 0.486)
 * but not spectral-clutter noise (Freefall→Go scores 0.725 despite being
 * noisy — that's a mid/high crossover issue, not a rhythmic conflict).
 * Conservative weight until Phase 2 (hat-band dispersion) adds the missing
 * spectral signal. */
export const PLANNER_JOIN_GROOVE_WEIGHT = 3;
/** Syncopation-gap tolerance for groove scoring: gaps below this are
 * normal variation between compatible DnB grooves and score no penalty.
 * Calibrated on X-Ray (Metrik Remix) vs Somewhere (Grafix): 0.84 vs 0.44
 * measured syncopation — the pair gallops under every grid-aligned blend
 * because the syncopated backbone fills the straight pattern's gaps. */
export const PLANNER_GROOVE_SYNCOPATION_TOLERANCE = 0.12;
/** Linear penalty slope applied to the syncopation gap above the
 * tolerance, subtracted from the groove-compatibility score. */
export const PLANNER_GROOVE_SYNCOPATION_PENALTY_SLOPE = 3;
/** Bars per side of the overlap-local syncopation window used by the
 * structural-conflict gate (outgoing's last K bars before mix-out vs the
 * incoming's first K bars after mix-in). */
export const PLANNER_GROOVE_LOCAL_WINDOW_BARS = 16;
/** Overlap-local syncopation gap above which two grooves are structurally
 * incompatible: any grid-aligned template superimposes the two backbone
 * patterns and gallops. Calibrated October 2026 on the four labeled pairs
 * (K=16): X-Ray→Somewhere 0.706 (gallops under every template) vs
 * LAMG→Barren 0.447 / Sanctuary→LAMG 0.174 / Deep Space→LAMG 0.176 (all
 * user-praised) — the threshold sits in the empty band between 0.447 and
 * 0.706. Whole-track gaps CANNOT separate these pairs (0.365 praised vs
 * 0.400 bad), so the gate fires only on overlap-local measurement; when
 * either side's window is drum-sparse or unmeasured the gate stays silent
 * (no gate beats a wrong gate). */
export const PLANNER_GROOVE_STRUCTURAL_CONFLICT_GAP = 0.58;
/** Groove score below which the planner AUTOMATICALLY selects bass_swap
 * instead of phrase_mix. Calibrated 9 October 2026 from the first A/B
 * audition of overlap-local rescoring (6 pairs): every trigger in the
 * -0.002..-0.207 band was noise (2 wins, 2 losses by ear) while the user's
 * principle is "phrase_mix whenever it works — bass_swap's fade-out/in
 * sequencing costs volume and energy". The bar therefore requires DECISIVE
 * conflict: the designed kick/snare label-swap case scores ~-0.95 and must
 * keep triggering; library-wide only ~0.6% of distinct pairs fall below
 * -0.45 (173 measured). Joins that prefer bass_swap without decisive
 * conflict belong in approved recipes (preview + approve), not in this
 * trigger. Provisional pending more labeled pairs. */
export const PLANNER_BASS_SWAP_TRIGGER_GROOVE = -0.45;
/** Sparse-overlap penalty weight: how strongly the planner avoids joins where
 * both tracks' overlap regions lack rhythmic content (the blend feels like
 * it dips, gets quiet, or loses momentum). Calibrated on the Phase 4 test
 * mix: all six user-identified problem joins had sparse overlap regions. */
export const PLANNER_SPARSE_OVERLAP_WEIGHT = 6;

export const DEFAULT_LOUDNESS_TARGET_LUFS = -14;
export const DEFAULT_TRUE_PEAK_CEILING_DB = -1;
export const DEFAULT_RENDER_SAMPLE_RATE_HZ = 48_000;
export const DEFAULT_RENDER_CHANNELS = 2;
export const DEFAULT_RENDER_WORKER_LIMIT = 1;
export const DEFAULT_PREVIEW_WINDOW_MS = 45_000;
export const MIN_PREVIEW_WINDOW_MS = 30_000;
export const MAX_PREVIEW_WINDOW_MS = 60_000;
export const DEFAULT_RENDER_EDGE_FADE_MS = 0;
export const MAX_RENDER_EDGE_FADE_MS = 5_000;
export const RENDER_DURATION_TOLERANCE_MS = 1_000;
export const RENDER_CHECK_RESIDUAL_FAIL_MS = 40;
export const RENDER_CHECK_AUDIO_CONFIDENT_MS = 20;
export const RENDER_CHECK_AUDIO_REVIEW_MS = 40;
/** Adjacent-track level step that fails a full render check. 5 LU (widened
 * from 3 in October 2026): DnB library loudness spans ~9 LU and the renderer
 * gain clamp is asymmetric (+3/−6), so a 3 LU threshold was unachievable for
 * many valid energy-arc transitions once the energy descriptor spread opened
 * up. The planner's joinLevel scoring still penalizes gaps at 1/3 falloff. */
export const RENDER_CHECK_LEVEL_STEP_FAIL_LU = 5;
/**
 * L00 (19 October loudness investigation): the loudness-continuity budget
 * for automatic verification of an ordinary handover. Product aim is 1 LU;
 * a measured endpoint discontinuity above the 2 LU budget blocks
 * "verified" (repair/review); above 3 LU is a severe failure. These are
 * the proposed conservative starting values from the incident handoff, to
 * be validated with matched-volume listening — do not silently enlarge
 * them because a library or gain bound makes them difficult to meet.
 * The whole-track planned gate above stays as a legacy diagnostic; the
 * measured budget below is the containment until L05's full profile.
 */
export const LOUDNESS_STEP_AIM_LU = 1;
export const LOUDNESS_STEP_VERIFY_BUDGET_LU = 2;
export const LOUDNESS_STEP_SEVERE_LU = 3;
/**
 * Identity of the loudness measurement policy behind render-check
 * verdicts, recorded on check results independently from
 * RENDERER_VERSION: a renderer bump must not masquerade as (nor hide) a
 * measurement-policy change, and a policy change must invalidate
 * cached verdicts without touching the renderer. Bump this whenever the
 * verdict logic or metric changes.
 *
 * History: "endpoint-step-v1" (L00, 19 October) gated the measured
 * endpoint step from two 10-second integrated windows per join.
 * "output-curve-v1" (L05) replaces it with one continuous ebur128 pass
 * over the master evaluated per join: endpoint anchors (8-bar aim, 4-bar
 * minimum, 90% coverage, 3 s trailing-window skip), bar-aggregated
 * overlap excursions beyond the 3 LU envelope, and the incoming native
 * body check.
 */
export const LOUDNESS_MEASUREMENT_POLICY_ID = "output-curve-v1";
export const LEVEL_MATCH_GAIN_MIN_DB = -6;
export const LEVEL_MATCH_GAIN_MAX_DB = 3;
/**
 * L01 (19 October loudness investigation): version of the level-match gain
 * policy stamped on every derived gain. A derived gain is only reused when
 * its policy version is current AND it was derived for the same track; a
 * policy bump re-derives every non-pinned gain on the next rebuild. The
 * 19 October incident: a replacement inherited the replaced track's
 * -0.1 dB (Feel Love Again's +1.9 dBTP source wanted -1.9 dB) because any
 * prior numeric gain was treated as pinned forever.
 */
export const LEVEL_MATCH_GAIN_POLICY_VERSION = 1;
export const RENDER_JOB_LIST_LIMIT_MAX = 50;
export const FFMPEG_STDERR_LIMIT_BYTES = 32 * 1024;
export const FFMPEG_ARGV_SOFT_LIMIT = 7_000;
export const CROSSFADE_CURVE = "hsin";

export const DNB_BPM_MIN = 160;
export const DNB_BPM_MAX = 190;
export const MAX_TEMPO_DEVIATION = 0.03;
/** Skip atempo only for floating-point identity when no duration is available. */
export const ATEMPO_SKIP_THRESHOLD = 1e-12;
/** Accumulated |rate−1|·duration below this may skip atempo (10 ms landmark budget). */
export const ATEMPO_DRIFT_BUDGET_MS = 10;
export const MIN_ANALYSIS_CONFIDENCE = 0.6;
/** Acceptance bar for reference-tempo locks (manual/published BPM hint
 * rescuing a rejected or disagreeing free estimate). The reference scorer
 * runs on a lower scale than the free estimator's confidence: 20
 * well-gridded library tracks (free confidence >= 0.85) score 0.35-0.70
 * on it (min 0.348, p25 0.413, median 0.503, October 2026 calibration) —
 * MIN_ANALYSIS_CONFIDENCE (0.6) sits at the controls' p90 and made the
 * lock path unreachable for real tracks. 0.42 accepts references that
 * grid at least as well as the control p25. */
export const REFERENCE_LOCK_MIN_CONFIDENCE = 0.42;
export const MIN_BPM_HINT_CONFIDENCE = 0.3;
export const PUBLISHED_BPM_INTEGER_TOLERANCE = 1.0;
export const PUBLISHED_BPM_FRACTION_TOLERANCE = 0.5;
export const DEFAULT_PHRASE_BARS = 16;
export type PhraseBarCount = 8 | 16 | 32;

export function normalizePhraseBars(value: number | null | undefined): PhraseBarCount {
  if (value === 32 || value === 8) {
    return value;
  }
  return 16;
}
export const PHRASE_BAR_OPTIONS = [8, 16, 32] as const;
export const DEFAULT_BASS_CROSSOVER_HZ = 180;
export const MIN_BASS_CROSSOVER_HZ = 120;
export const MAX_BASS_CROSSOVER_HZ = 250;
export const DEFAULT_BASS_SWAP_RAMP_MS = 40;
export const MIN_BASS_SWAP_RAMP_MS = 20;
export const MAX_BASS_SWAP_RAMP_MS = 80;
export const DEFAULT_BASS_LOW_ATTENUATION_DB = -24;
export const DEFAULT_MID_DIP_DB = -6;
export const BAND_HIGH_CROSSOVER_HZ = 2500;
export const PHRASE_MIX_HIGHPASS_HZ = 250;
export const ANALYSIS_JOB_LIST_LIMIT_MAX = 50;
