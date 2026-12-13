# Tool contracts

All tools return the application envelope:

```ts
{ ok: true, data: T, warnings: string[] } | { ok: false, error: { code, message, retryable, details? } }
```

Plus a short `text` content fallback. Source `filePath` is never included in `data`.

## `get_server_status`

- Input: `{}`
- Output data: `{ name, version, databaseReady, libraryRootCount, libraryRootsReady, outputRootConfigured, ffmpegAvailable, ffprobeAvailable, ffmpegVersion, ffprobeVersion, supportedExtensions, enrichment?: { enabled, musicbrainz, deezer, acoustidConfigured } }`
- Never includes API keys, contact strings, or absolute paths

## `scan_library`

- Input: `{ dryRun?: boolean }`
- Output data: `{ dryRun, rootsScanned, filesSeen, upserted, moved, skippedUnsupported, skippedMalformed, markedMissing }`
- Does not accept a path argument.

## `search_tracks`

- Input: optional `query`, `artist`, `bpmMin`/`bpmMax`, `musicalKey`, `camelotKey`, `energyMin`/`energyMax`, `minRating`, `subBassMin`/`subBassMax`, `brightnessMin`/`brightnessMax` (top-level shortcuts for the analyzed sub-bass ratio and spectral brightness), `subgenres` + `subgenresMatch`, `moods` + `moodsMatch`, `tags` + `tagsMatch`, `analysisStatus`, `descriptors` (`energy`/`danceability`/`valence`/`acousticness`/`melodicness`/`subBass`/`brightness` each `{min,max}`), `genres` include/exclude, `sort`, `direction`, `limit` (1–50), `cursor`
- Output data: `{ tracks, nextCursor, limit, sort, direction }`

## `get_track`

- Input: `{ trackId }` (UUID)
- Output: public track plus `cuePoints`
- Errors: `TRACK_NOT_FOUND`

## `update_track_metadata`

- Input: `{ trackId }` plus at least one of `energy`, `rating`, `moods`, `subgenres`, `tags`, `notes`, `bpm`, `musicalKey`, `album`, `label`, `releaseDate`, `isrc`, `genres`
- Manual fields set provenance to `manual` and survive a later file scan and enrichment
- Errors: `TRACK_NOT_FOUND`, `INVALID_METADATA`

## `get_library_stats`

- Input: `{}`
- Output data: counts, `extensionCounts`, missing-field counts, `totalDurationMs`, `analysisCoverage` (analyzed/notAnalyzed, engine versions, accepted/rejected/reference/bpmHintOnly), `metadataCoverage` (bpm/key by source, energy, moods, genres, isrc, label, releaseDate, recordingMbid, duplicateGroups), `descriptorPercentiles` (p10/p50/p90 for energy, danceability, valence, acousticness, melodicness, subBass, brightness)

## `set_cue_points`

- Input: `{ trackId, cuePoints: [{ type, positionMs, ... }], beatAnchorMs? }` — replaces the full list; optional anchor reconstructs the stored grid
- Errors: `TRACK_NOT_FOUND`, `INVALID_METADATA`, `INVALID_BEAT_GRID`

## `start_track_analysis`

- Input: `{ trackIds?: UUID[], planningReadyOnly?: boolean, scope?: ids|planningReady|unanalyzed|stale|all, engines?: ["dnb-crate-dsp"] }` — pass trackIds, planningReadyOnly=true, or a non-ids scope. Whole-library is allowed via `scope`. DSP is the only analysis engine. A pure `ids` request or `scope: "all"` forces a DSP recompute even when rows look current (`forceDsp` on the job); selector scopes stay freshness-gated, now including tempo-bound and beat-anchor input changes.
- Output: analysis job
- Errors: `TRACK_NOT_FOUND`, `ANALYSIS_FAILED`, `INVALID_METADATA` when the selection resolves to zero tracks

## `backfill_loudness_evidence`

- Input: `{ trackIds?: UUID[] }` — omit `trackIds` to run a resumable loudness-only backfill across all readable tracks in the library (`track_loudness` curves; beat grids and keys are untouched).
- Output: `{ policyVersion, considered, measured, reused, failed }`

## `get_analysis_status`

- Input: `{ analysisJobId? }`
- Output: `{ jobs: AnalysisJob[] }`
- Errors: `ANALYSIS_JOB_NOT_FOUND`

## `get_track_analysis`

- Output: grid, BPM/key with confidence, bands, suggested cues, canonical vs analyzed provenance, descriptors (`chromaVector`, `tempoEvidence`)
- Errors: `TRACK_NOT_FOUND`, `ANALYSIS_FAILED` (not yet analyzed; retryable)

## `compare_track_analyses`

- Input: `{ trackId, engine? }`
- Output: per-engine BPM/key/sections plus `chromaVector` when the DSP row has one

## `get_track_sections`

- Input: `{ trackId, engine? }`

## `start_metadata_enrichment`

- Input: `{ scope?: unmatched|all|ids, trackIds?, dryRun?, limit? }` — default scope `unmatched`
- Output: enrichment job
- `dryRun` looks up and reports without writing track fields
- Errors: `ENRICHMENT_FAILED`, `TRACK_NOT_FOUND`, `CONFIG_INVALID` when enrichment is disabled in the config
- Never writes tags to audio files; never overwrites `manual`

## `get_enrichment_status`

- Input: `{ enrichmentJobId? }`
- Output: `{ jobs: EnrichmentJob[] }`
- Errors: `ENRICHMENT_JOB_NOT_FOUND`

## `get_enrichment_report`

- Input: `{}`
- Output: `{ matchedByMethod, unmatched, needsReview, bpmWritten, bpmDisagreements, duplicateGroups, rows[] }`

## `get_analysis_report`

- Input: `{}`
- Output: `{ inRange: { count, withinHalf }, outOfRange: { count }, engines[], needsReview[], disagreements[] }`
- `withinHalf` is computed only on published/manual BPM inside 160–190. Out-of-range published values are `needsReview` with `publishedFolded`.

## `create_cue_preview`

- Input: `{ trackId, cue?: intro_start|drop|breakdown|outro_start, windowMs? }`
- Output: `{ trackId, cue, positionMs, outputRelpath }`

## `plan_transition`

- Input: `{ outgoingTrackId, incomingTrackId, preferredType?, barCount?, targetBpm?, allowExcessiveTempo?, allowLowConfidence?, allowDropIn? }`
- Output: `{ proposals: TransitionProposal[] }` ranked; analyzer-derived cues are reasons, not blockers; incoming `drop` only when `preferredType=bass_swap` and `allowDropIn`
- Structural eligibility is shared with the set planner: when the overlap-local groove gate conflicts on the resolved window, aligned proposals are returned infeasible with the `groove-syncopation-conflict` blocker and crossfade is the feasible aligned alternative. `allowLowConfidence` / `allowExcessiveTempo` remain explicit overrides for grid/tempo feasibility only — they do not bypass structural conflict.

## `inspect_transition`

- Input: `{ setPlanId, transitionId }`
- Output: one structured evidence view for a saved join — stored treatment (type, duration, bars, target BPM, selection reason, F7 pair stamp, applied recipe), placed source windows for both sides (start/end, playback rate, the outgoing's overlap start in source coordinates), alignment provenance (offset, period, mode, onset-lock beats), the groove-gate numbers recorded at selection (gap, per-side means and measured bars, window positions, abstention reason), what the planner would choose for the pair today, and per-template alternatives with F6-eligibility blockers. Read-only diagnostic surface; the CLI equivalent is `transition:inspect --plan UUID --transition UUID`.

## `compare_transition_variants`

- Input: `{ setPlanId, transitionId, windowMs?, allowLowConfidence? }`
- Output: the stored treatment plus every other feasible aligned template for one saved join, each with a queued preview render on the same frozen windows (comparable loudness). Per-variant: template, isStored, feasibility (F6 parity), blockers, preview job id. After the previews finish, present the listen files; record the owner's verdict per variant with `rate_transition`. The CLI is `transition:compare --plan UUID --transition UUID [--wait]`.

## `repair_set_plan`

- Input: `{ setPlanId, entryId, newIncomingTrackId, protectedTransitionIds? }`
- Output: the updated plan plus a surgical diff — which join changed (from/to track titles), how many protected transitions survived untouched, and what was replanned. Built on F7 pair-aware invalidation: only the changed adjacency is replanned; every other join keeps its stored treatment exactly, including approved recipes. The CLI is `plan:repair --plan UUID --entry UUID --with TRACK_UUID [--protect ID1,ID2]`.

## `validate_transition`

- Input: type plus optional duration/rates/overrides
- Output: `{ valid, feasible, errors, warnings }`; validates against the same structural eligibility as set planning, so a template the full planner would crossfade cannot validate as feasible here

## `get_planning_readiness`

- Input: `{ trackId? }`
- Output: per-track missing BPM/key/energy/file plus cue types

## `find_compatible_tracks`

- Input: `{ sourceTrackId, direction?, limit?, preferredMoods?, descriptors?, genres?, ... }`
- Output: ranked candidates with score components and reason codes

## `create_set_plan`

- Input: `{ name?, targetDurationMs?, targetDurationMinutes?, replayFromPlanId?, ... }`
- `replayFromPlanId` reuses stored history (including opener IDs when available), seed and default strength under current policy and evidence. The explanation records `historyMode: "replay"`. The CLI flag is `plan:create --name NAME --replay-from PLAN_UUID`.
- [Automatic rotation](scoring.md#repeat-requests) includes verified short workflows. `explanation.openerSearch` can include each route's `partial`, `merit` and `weakestJoinPenalty`; these are ranking diagnostics, not output verification.

- Input: name, optional `targetDurationMinutes` or `targetDurationMs` (default 60 minutes; 1 minute–8 hours), BPM/arc/required/excluded/preferences/start/end/seed, `descriptors` 0–1 ranges, `genres` include/exclude, `qualityPolicy`, `requiredTransitions`
- Output: `{ plan, explanation, validation, partial, quality }`
- Errors: `TRACK_NOT_FOUND` when a required/start/end id does not exist. Named start/end and required tracks override pool filters (descriptors, genres include, BPM, rating); an explicitly excluded track/artist/genre, missing file or `unmixable` tag still rejects the pin.
- Pool and selection exclusions appear in `explanation.rejected` (first 50 records). A narrow pool can still produce a complete short plan. Check `partial` and `quality` for readiness; `harmonicImportance` changes ranking, not strict key eligibility.
- New plans default to `qualityPolicy: "strict"`. Joins always use continuity windows, supported sequential, and timing version 2.

## `get_set_plan` / `list_set_plans`

- Errors: `SET_PLAN_NOT_FOUND`

## `update_set_plan`

- One of: `name`, `replaceTrack`, `setTrim`, `setTransition`, `setPlaybackRate`, `setGain`, `clearGain`, `applyTransition`, `moveEntry`
- `setGain` pins an entry's `gainDb` within `[−6, +3] dB` (`gainSource: "pinned"`, bound to `trackId`), reporting peak or neighbor-step conflicts as warnings rather than silently clamping. `clearGain` removes the pin so gains re-derive cleanly.
- Rebuilds timeline; rejects structurally invalid edits with `INVALID_SET_PLAN`
- `applyTransition` keeps `outgoing.sourceStartMs = min(existing, proposal)` so a phrase-length proposal does not collapse the playable window below 90 s. `incoming.sourceEndMs` is only written when the incoming entry is last (no `transitionToNext`).
- Analysis rows include `gridSource` (`analyzed` | `reference` | `anchor`, plus leftover `sidecar` reads) and optional `descriptors.audioStartMs` / `audioEndMs`. Reference grids never change canonical BPM/key.
- `validate_set_plan` warns `WINDOW_IN_SILENCE` when `sourceEndMs` is more than 250 ms past `descriptors.audioEndMs`. Render readiness blocks only when the whole overlap sits past `audioEndMs`.

## `delete_set_plan`

- Input: `{ setPlanId, confirm: true }`

## `validate_set_plan`

- Errors: `SET_PLAN_NOT_FOUND`
- Output also includes optional `renderReadiness` (FFmpeg presence, fingerprint mismatches, unreadable files, trims shorter than the planned crossfade) and the per-join `quality` report (`readyForAudition`, harmonic class, fallback reasons, recipe status)

## `list_approved_recipes`

- Input: optional `outgoingTrackId`, `incomingTrackId`
- Output: accepted/protected recipes with titles, type, bars, and shape

## `record_hour_feedback`

- Input: `{ renderJobId, outputChecksum, quote, accepted }`
- Append-only. Scoped to that full render and plan content hash. Repeating the latest identical verdict is idempotent

## `list_hour_feedback`

- Input: optional `renderJobId`
- Newest first. Changed plans and new renders do not inherit verdicts

## `rate_transition` / `list_transition_feedback` / `get_transition_preferences`

- Append-only pair/recipe listen ratings and the deterministic planner bonus

## `select_track_evidence`

- Input: `{ trackId, rhythmEngine?, structureEngine?, keyEngine?, reason? }`
- Null keeps the DSP default. Does not re-analyse the crate

## `create_transition_preview`

- Input: `{ setPlanId, transitionId, windowMs?, template?, barCount?, allowLowConfidence? }`
- Output: render job (queued or cache hit)
- Errors: `SET_PLAN_NOT_FOUND`, `INVALID_SET_PLAN`, `FFMPEG_UNAVAILABLE`, `AUDIO_FILE_UNAVAILABLE`

## `start_set_render`

- Input: `{ setPlanId, outputFormat?: "flac", edgeFadeMs?, allowLowConfidence?, allowExcessiveTempo?, allowOverlongDuration? }` — `allowOverlongDuration` lifts duration/window blockers only
- Returns immediately with a job id. Poll `get_render_status`. Full renders write a 24-bit master (`outputRootRelativePath`) and a 16-bit listen FLAC named from the plan (`listenRootRelativePath`).
- Errors: `SET_PLAN_NOT_FOUND`, `INVALID_SET_PLAN`, `FFMPEG_UNAVAILABLE`. Strict plans also refuse if `readyForAudition` is false.

## `get_render_status` / `list_render_jobs`

- Status includes `outputRootRelativePath` (24-bit master) and `listenRootRelativePath` (16-bit named listen copy) when a full render succeeded. Never absolute paths.
- Errors: `RENDER_JOB_NOT_FOUND`

## `cancel_render_job`

- Input: `{ renderJobId, confirm: true }`
- Kills the FFmpeg child if running

## `get_render_manifest`

- `get_render_manifest` tracks include `downbeatOffsetMs`, `alignmentPeriodMs`, and `alignmentMode` (`bar` | `beat`)
- Errors: `RENDER_JOB_NOT_FOUND`, `RENDER_FAILED` (not finished; `retryable` while queued/running)

## Resources

- `dnbcrate://tracks/{trackId}`
- `dnbcrate://tracks/{trackId}/analysis`
- `dnbcrate://set-plans/{setPlanId}`
- `dnbcrate://renders/{renderJobId}/manifest`

## Prompt

- `build-dnb-set` argument `request`: natural-language brief → `start_mix_workflow`, then poll until verified or blocked

## First-mix workflows

- `start_mix_workflow`: `{requestToken, brief, autoRepair?}`. The brief uses `create_set_plan` fields and requires strict quality. Starts asynchronously and returns a persisted workflow (`repairs[]` and `result.report` populated on completion). `autoRepair` defaults to `true` (bounded automatic repair for loudness continuity and stored-grid residuals, never altering user pins). Reusing a token with a different brief fails.
- `get_mix_workflow`: `{id}`. Returns status/stage, stage-local progress, immutable brief, effective settings, dependency identities, candidate fingerprints, analysis IDs, plan ID, render attempt IDs, structured issues and final master/listen references. Errors: `MIX_WORKFLOW_NOT_FOUND`.
- `resume_mix_workflow`: `{id}`. Reuses completed valid work and child jobs. Never silently replaces an existing plan. Errors: `MIX_WORKFLOW_NOT_FOUND`.
- `cancel_mix_workflow`: `{id}`. Stops further scheduling and cancels exclusively owned children. Errors: `MIX_WORKFLOW_NOT_FOUND`.
- `get_mix_preflight`: `{}`. Checks configured roots, output access and native prerequisites. Conditional Rubber Band requirements are checked against the actual plan.

Every issue has `code`, `severity`, `stage`, `retryable`, `message`, and `nextAction`; affected IDs/counts are included where known. New workflow results use logical IDs and output-root-relative references, without exposing configured absolute paths. `succeeded` requires both verified deliverables. Analysis jobs include optional `keyStages`; a successful batch can still contain key-stage failures. See [first-mix onboarding](first-mix.md) for CLI equivalents and recovery semantics.
