# Scoring and planning

The planner is deterministic for a fixed catalog, evidence, policy, brief, seed and **resolved history**. A host model turns “soulful liquid, peak at 45 minutes” into `create_set_plan` fields. Scores are not embeddings.

## Repeat requests

Automatic history uses the six most recently updated qualifying plans. Plans with eight or more entries qualify, as do shorter mixes verified by a successful workflow since the last plan edit. Short drafts do not. A new request token lets the same brief and seed rotate against that history. `variety.referencePlanIds` explicitly selects history; with an empty list, `history: "off"` disables it. `strength: 0` removes the costs. These are preferences; a pinned or uniquely suitable track may repeat.

Policy 2 records reference IDs, track IDs, directed pairs, opener IDs and primary-artist counts in `explanation.variety`. `replayFromPlanId` reuses those inputs and seed under current policy; older plans without opener history contribute no opener penalty on replay. Edits and remixes of the same production count as one family. A repeat is charged once even if both recording key and family match.

Inspect `pnpm exec tsx tools/scripts/summarize-plan.mts PLAN_UUID` for selection history, repeat counts and alternate openers alongside the current tracklist. Selection diagnostics describe the original pick; a later structural edit can change the actual order.

## Default weights

| Component                   | Weight                    | Notes                                                                                                                                     |
| --------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Mood overlap                | 8                         | Requested moods present on the candidate                                                                                                  |
| Tag overlap                 | 4                         | Half the mood weight                                                                                                                      |
| Subgenre overlap            | 8                         |                                                                                                                                           |
| Target-energy proximity     | 12                        | Interpolated from `requestedArc`                                                                                                          |
| BPM compatibility           | 12                        | Falls off over ±8 BPM                                                                                                                     |
| Harmonic (Camelot)          | 10 × `harmonicImportance` | Same 1.0; relative / adjacent same-mode 0.85; other 1/2 number steps 0.45/0.15; else 0. Scaled by lower key confidence                    |
| Feedback                    | 6                         | Dislike penalty on the pair. Stored likes do not boost set-plan selection; they feed interactive transition planning and approved recipes |
| Join level                  | 6                         | −max(0, abs(ΔLUFS) − 3) / 3 before weighting, using fresh short-term medians or integrated fallback                                       |
| Join structure              | 8                         | Incoming drop ≥ 16 bars and/or outgoing quiet tail                                                                                        |
| Join aligned                | 10                        | Both grids accepted and BPM within ±3%                                                                                                    |
| Join harmonic               | 8 × `harmonicImportance`  | Same confidence-weighted input as harmonic; combined weight 18. See the [rotation trial](benchmark.md#repeat-requests).                   |
| Join mood                   | 7                         | Valence penalty starts above 0.1 gap, brightness above 0.02; raw score <0.15 gives `JOIN_MOOD_CLASH`                                      |
| Genre prior                 | 4                         | liquid funk / neurofunk / jump up / jungle                                                                                                |
| Personal rating             | 6                         | 1–5 scaled to 0–1                                                                                                                         |
| Preferred-artist bonus      | 8                         |                                                                                                                                           |
| Exploration                 | 4 × `explorationWeight`   | Seeded hash of `seed + trackId`                                                                                                           |
| Repeated-artist penalty     | −20                       | Inside `artistRepeatSpacing`                                                                                                              |
| Recently-used penalty       | −8                        | Already in the plan                                                                                                                       |
| Variety: repeated recording | −8 × variety weight       | Same recording or family (`RECENT_MIX_RECORDING`)                                                                                         |
| Variety: repeated opener    | −6 × variety weight       | Opening again with a recent opener (`RECENT_MIX_OPENER`)                                                                                  |
| Variety: repeated pair      | −4 × variety weight       | Same directed recording or family pair (`RECENT_MIX_PAIR`)                                                                                |
| Variety: recent artist      | −2 × variety weight       | Per recent plan featuring the primary artist (`RECENT_MIX_ARTIST`)                                                                        |
| Missing BPM/key/energy      | −10                       | Split across the three fields                                                                                                             |
| Structure                   | 6                         | Outro/intro length similarity                                                                                                             |

Effective energy is `track.energy ?? round(1 + 9·descriptors.energy)`. Suggested-only energy keeps a ×0.6 weight. `bpmHint` scores BPM at half weight and satisfies pool filters; aligned templates still need an accepted grid. Empty manual moods fall back to mood presets. Duplicate `recording_key` is rejected. Artist spacing uses `artist_canonical`.

`planner.ts` also adds file-edge groove (weight 3) and sparse-overlap (weight 6) adjustments to `joinMood`. These are ranking hints. The window search evaluates the actual placed material. The variety multiplier defaults to 0.7; exploration defaults to 0.65.

## From library to sequence

1. `pool.ts` applies exclusions, rating, BPM, stability, descriptor and genre filters. Unrated tracks pass `minRating`. The `unmixable` tag excludes even a pin. Descriptor relaxation, when triggered, is ±0.08 / ±0.16 / ±0.24 from the original ranges. Phase suspects sit out when **more than 12** otherwise eligible non-suspects exist. Twelve is a reserve threshold, not a minimum crate size.
2. Strict selection tests the sequence, including artist spacing, grid and key evidence, harmony, window feasibility, residuals, energy and connected loudness. The picker and duration repair exclude recording families already used. See [mixing](mixing.md#quality) for gates and exceptions. `harmonicImportance: 0` removes the ranking preference; it does **not** change strict eligibility.
3. For the top 12 immediate candidates, look one join ahead. For A → B, score C from the remaining pool against B (or the tail of B's required chain), even when A → C is impossible. Inspect up to eight ranked continuations in strict mode against the whole proposed sequence. Re-rank by `total + requiredProgress + 0.35 × lookahead`. A positive exploration weight enables a seeded draw within `4 × explorationWeight` points of best. Ranking ties use track ID.
4. For a strict multi-track request with recent history, positive variety strength and no named opener, compare two whole routes. A blocked or off-target result can trigger up to three alternate opener attempts even without history. Required material, completeness and distance outside the fill tolerance come first. Within a tier, `plan-choice.ts` rewards average mood, tag, subgenre and arc fit, ratings, artist preferences, feedback, freshness and seeded exploration. It subtracts duration error (up to one point), mean placed-join risk and twice the weakest join's risk. Risk reflects predicted residual, continuity valley, measured local disagreement and a small cost for 8-bar blends. Missing evidence earns no bonus. A challenger must improve merit by more than `explorationWeight` on otherwise equal routes. The comparison is recorded in `explanation.openerSearch`.

## Quality

New plans default to `qualityPolicy: "strict"`. `phrase_mix` and `bass_swap` count as aligned. An unexplained `other` / unknown key or crossfade fails quality. A `requiredTransitions` pair pin alone does not waive quality. `qualityPolicy: "off"` is for drafts and fixtures; the mix workflow requires strict quality.

## Timing

- Default overlap: **30 s**. Tempo-mismatched pairs use an **8 s** crossfade.
- Minimum playable window: **90 s** when the source is long enough.
- Planner fill and `DURATION_OFF_TARGET` warnings: 2.5% of target, bounded to 30–90 s. Readiness: 1/12 of target, bounded to 60–300 s.
- Aligned pairs tempo-match within ±3%. Same-integer pairs stay on that integer. New briefs omit `targetBpm`.

## Energy arc default

`3` at 0 → `9` at 0.75 → `6` at 1.0.

## Limits

- Cues are never invented.
- Missing BPM/key/energy penalizes a candidate; values are not fabricated.
- A library that cannot fill the target returns a **partial** plan.
- Unknown keys score 0 for harmony.
- The search is bounded. A partial result does not prove that no valid order exists.
