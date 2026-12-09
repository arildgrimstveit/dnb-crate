# Implementation Session — Complete Commit Ledger

> **Status: HISTORICAL SNAPSHOT** (as of `98847da`, 10 October 2026). Records what shipped for the
> 8 October review plan. Follow-up work against the [10 October implementation review]
> (implementation-review-2026-10-10.md) — findings R1–R14, the follow-up commit table, and the
> deck-verifier recalibration — is appended at the end of this file and continues on `main`.

**Baseline:** `8dc0110` (review snapshot, 8 October 2026)
**HEAD:** `98847da` (exact replay from frozen context, 10 October 2026)
**Total:** 50 commits (36 from the implementation agent, 14 from the parallel DSP/planning agent)
**Source plan:** `docs/plans/repository-review-2026-10-08.md`
**Gates on HEAD:** both CI lanes green (Linux + Windows smoke), full test suite (67 files, 617+ tests), typecheck, lint, exports, format — all passing.

---

## Implementation Agent Commits (36)

### Batch 1–2: Trustworthy coordinates + honest QC

#### 1. `1bb16f4` — fix(render:check): place grids from manifest coordinates; audio scan reports honestly

- **Finding:** F1 (P1, reproduced) + F2 step 1 (P1, reproduced)
- **What:** The checker re-applied the recorded `downbeatOffsetMs` to the incoming start, double-counting it. The mixed-decode scan returned `advisory` on inconclusive evidence, which suppressed stored-grid failures.
- **How:** Added `placedIncomingOverlapStartMs` documenting the manifest coordinate contract (placed coordinates; offset is provenance, never a transform). Rewrote `diagnoseRenderedMix` to report mix quality only; alignment is explicitly `unmeasured` with a reason. Removed the advisory-clears-failure escape.
- **Why:** The double-count produced phantom residuals on every aligned join with a nonzero offset (review probe: placed start 80, offset 80 → read −80 instead of 0). The advisory override masked genuinely bad grids — a known-bad case could pass solely because evidence was missing.
- **Tests:** 5 unit cases (review probe, outgoing-end fallback, whole-beat shift, non-unit rates, genuine-misalignment control) + full render→check E2E.

### Batch 3: Local evidence + feasibility parity

#### 2. `0533c3f` — fix(planner): groove gate measures the actual overlap interval

- **Finding:** F3 (P1, reproduced)
- **What:** The structural groove gate sampled the outgoing's 16 bars _before_ its mix-out, not the actual overlap.
- **How:** Each side now samples from its own overlap start (outgoing `mixOutMs`, incoming aligned `mixInMs`) over the join's actual bar count (8/16/32). Added `localBeatProfile` + `beatIndexAtOrAfter` for overlap-local beat profiles with `grooveCompatibility`'s `positioned` mode.
- **Why:** A conflict only in bars 48–63 crossfaded while the same conflict in actual overlap bars 64–79 passed as `phrase_mix`. The fixed 16-bar span also misrepresented 8- and 32-bar overlaps.
- **Tests:** 10 cases (before/within/after overlap, 8/16/32-bar windows, partial coverage at series end, sparse abstention, nonzero origins, fractional starts, unequal rates). 8 of them fail against the pre-fix gate.

#### 3. `d6508e6` — fix(planner): transition proposals share structural eligibility; groove recalibration

- **Finding:** F6 (P2, code-traced)
- **What:** `plan_transition` could return aligned templates as feasible even when the shared chooser crossfaded for structural conflict. Also shipped the `groove-window-recalibrate.mts` tool.
- **How:** The structural gate is evaluated on each proposal's resolved window with the same shared function the set planner uses, so set planning, proposals, and validation report identical eligibility and reasons. Grid/tempo override flags (`allowLowConfidence` / `allowExcessiveTempo`) remain explicit and cannot bypass structural conflict.
- **Why:** The proposer dropped the chooser's rejection and computed a fresh window — a silent bypass of the only gate that prevents galloping blends.
- **Recalibration evidence:** 576 aligned joins across 50 recent plans replayed at each join's own mix-out/mix-in found **zero gate decisions that differ** between old and corrected windows — no existing plan changes treatment.
- **Tests:** 5 cases (proposer infeasible on conflict, no conflict outside overlap, validation parity, sparse abstention, override distinction).

### Batch 4: Immutable jobs (two separate commits as the plan required)

#### 4. `1450f0c` — fix(render): queued jobs verify frozen source identity (F4a)

- **Finding:** F4a (P1, code-traced + reproduced)
- **What:** `hydrateSegment` compared the decoded file against the _live_ track fingerprint, not the one frozen at enqueue time. A same-size interior edit was invisible to the head/tail fingerprint (first/last 64 KiB).
- **How:** Render requests freeze `sourceContentSha256` (full-content SHA-256 per source, computed once at queue time with a bounded in-process cache keyed by path+size+mtime+fingerprint). Execution verifies against the frozen hash; interior edits reject; identical-byte moves still render; legacy requests fall back to the frozen cheap fingerprint then the live-row comparison.
- **Why:** Replacing a file and rescanning made the live check pass while the queued plan still had different bytes. Preview cache identities change once (effective frozen inputs now include content bytes).
- **Tests:** 3 E2E cases (interior edit rejects after enqueue, move renders, legacy policy documented with the gap shown).

#### 5. `e712e3c` — fix(render): freeze canonical metadata for queued quality (F4b)

- **Finding:** F4b (P1, code-traced + reproduced)
- **What:** `snapshotTrackEvidence` captured analysis rows but no canonical metadata. Manual/published keys could be replaced by analyzed keys; plans could pass live quality and fail queued quality, or change result after later metadata edits.
- **How:** Requests freeze a canonical block (musicalKey, camelotKey, keySource, keyConfidence, nativeBpm, effectiveEnergy, keyAnalyzerName, gridEngine) computed with the same resolvers the live quality path uses. Absent analysis no longer means absent canonical metadata.
- **Why:** A snapshot with no analysis had `present: false`, null key, null confidence even when the catalog had a valid manual key. Frozen quality consulted live key source and live energy.
- **Tests:** 4 unit cases (manual key without analysis, conflicting analyzed key with manual precedence, split engine identities, post-edit stability).

### Batch 5: Contracts + freshness

#### 6. `10dd494` — fix(domain): descriptor schema keeps committed and 3.12 fields (F5)

- **Finding:** F5 (P2, reproduced)
- **What:** `sonicDescriptorsSchema` omitted `grooveSyncopation`, `backbeatConcentration`, `bars.syncopation`, and the DSP 3.12 phase diagnostics. Parsing a descriptor through the schema silently stripped them.
- **How:** Schema mirrors `SonicDescriptors` exactly including optionality. Added `SONIC_DESCRIPTOR_KEYS`/`BAR_SERIES_KEYS` key-list guards (compile-time `AssertEmpty` + runtime equality with the zod shape keys). Round-trip fixtures pin every field survives parsing and JSON serialization. The type-side was reconciled: `energy`, `danceability`, `chromaVector`, `tempoEvidence` became optional to match what pre-3.x descriptors and the schema always allowed.
- **Why:** Schema-driven clients (MCP) couldn't depend on committed data. Bidirectional assignability cannot catch an optional field added to one side only — the key-list guards close that hole permanently.

#### 7. `14e6c51` — fix(tools): recalibrate script satisfies tools typecheck and lint

- **What:** The `groove-window-recalibrate.mts` script had TypeScript errors in the tools tsconfig project and lint issues.
- **Why:** The tools project typecheck (`tsc -p tools/tsconfig.json`) wasn't run before the initial commit.

#### 8. `67d5de2` — fix(analysis): freshness covers inputs; anchor edits invalidate grid features (F9)

- **Finding:** F9 (P2, code-traced)
- **What:** `dspCurrent` judged freshness by analyzer version, fingerprint, and reference BPM only — changing the configured tempo range or beat anchor left stale rows "current." `setBeatAnchor` spread the existing row, leaving grid-indexed sections, kick/snare arrays, per-bar syncopation, and groove/phase descriptors describing the _previous_ grid.
- **How:** A versioned input identity (`dsp-identity.ts`, shared by the coordinator check, the stage rows, and the stale-scope selection) covers tempo bounds + beat anchor. Unset optional inputs keep the bare-version identity so existing libraries are not mass-invalidated. Anchor edits strip grid-indexed features via `stripGridIndexedFeatures` (independent loudness/band/chroma/energy survive). Reference locks are manual/published only; the analyzed-BPM writeback echo is never passed back as a reference. Explicit `trackIds` or `scope: "all"` forces a DSP pass (`forceDsp` via migration 021, idempotent ALTER).
- **Why:** The documented "rerun after changing the tempo range" performed no DSP work. Old descriptors were being interpreted against a new grid origin.
- **Tests:** 4 cases (tempo-bound change triggers re-analysis and idempotent rerun, force for explicit ids, anchor strips grid features + row goes stale, reference-removal re-runs).

### Batch 6: Editing + replay

#### 9. `1182a6f` — fix(plan-editor): structural edits invalidate changed adjacencies (F7)

- **Finding:** F7 (P2, reproduced)
- **What:** `moveEntry` reorders entries and `buildEntries` reused any existing outgoing transition keyed only by track ID. Moving `[A,B,C,D]` to `[A,C,B,D]` carried A→B's parameters onto A→C. Edited plans saved the old explanation's rankings as if current.
- **How:** `buildEntries` stamps every transition with `incomingTrackId` (pair identity). `updateSetPlan` drops transitions whose incoming side changed after any structural edit; unchanged adjacencies keep their treatments. Changed adjacencies mark the explanation `edited` (timestamp + changed-join list) so stored rankings are read as stale.
- **Why:** Numeric validation can't establish that B-specific cue/automation settings are still musically intended for C. Chain-tempo rates stay as stored; downstream re-derivation is documented follow-up.
- **Tests:** 2 cases (middle move replans all changed pairs with new ids + pair stamps, rotation keeps unchanged pair's exact transition, no-op trim leaves explanation unmarked).

#### 10. `2e9bcf0` — fix(planner): automatic history is explicit, filtered and recorded (F8)

- **Finding:** F8 (P2, code-traced)
- **What:** `createSetPlan` silently picked variety history, fetching only the 12 most recent plans before filtering for 8+ entries — short drafts could hide older qualifying history. None of the resolved inputs were persisted.
- **How:** History resolution is now explicit: `"explicit"` (from the brief), `"auto"` (default; scans `VARIETY_AUTO_HISTORY_SCAN = 64` recent, filters eligibility _before_ taking `VARIETY_RECENT_PLAN_WINDOW = 6`), `"off"`. Every plan records `historyMode`, resolved `referencePlanIds`, `recentArtistUses`, and `policyVersion` in `explanation.variety`.
- **Why:** "Same catalog + constraints + seed" was no longer a sufficient reproducibility claim — generating a plan changed future planning.
- **Tests:** 3 cases (records resolved auto history, 14 short drafts don't hide older qualifying plan, explicit off mode).

### Batch 7: Independent audio verifier

#### 11. `d3cfec5` — fix(render:check): unique phase-4 scratch names for concurrent checks

- **What:** Phase-4 PCM decode used a deterministic filename (`phase4-N.pcm`); concurrent checks of the same render could collide.
- **How:** Added a random 8-character token per invocation.

#### 12. `2cadaf6` — feat(render:check): independent deck-probe alignment verifier (F2 step 2)

- **Finding:** F2 step 2 (P1, the review's most-demanding gap)
- **What:** The mixed-decode scan cannot attribute transients to decks, so alignment had no audio measurement at all.
- **How:** `verifyDeckAlignment` decodes each deck's OWN placed source window, beat-locks measured onset trains to the projected frozen grids, and compares in output time: inter-deck offset with beat-phase wrapping (whole-beat relationships stay phase-equivalent — bar-phase judgment needs downbeat anchors and belongs to the grid checks), start/end-half drift, honest abstention when either train is too sparse. Modes: `--audio fast` (default; 10s midpoint probe, 2 decodes per aligned join), `full` (whole overlap + half-drift), `off`.
- **Calibration:** First run on the two accepted-listen renders (47 aligned joins): **0 measured fails, 12 pass, 7 review, 28 unmeasured** — no hard false positives. The initial run exposed two measurement flaws (phrase-period alignment windows disabled wrapping; raw full-band onset clouds paired musical content instead of beats) — fixed by deriving the beat period from the frozen grid and beat-locking each train.
- **Why:** Verdicts stay advisory; the stored-grid residual remains the only alignment gate until the labeled corpus grows.

#### 13. `3710089` — test(planning): make the prolific-rotation fixture deterministic

- **What:** The auto-references test seeded 20 identical tracks with fresh random UUIDs; planner tie-breaks hash seed+trackId (deterministic per catalog, random across runs) and the fixture was supply-constrained (plan 1 consumed 7 of 14 soloists, forcing a Prolific into plan 2).
- **How:** Fixed with 20 soloists (fresh supply guaranteed) and a pinned Prolific opener (guaranteed history to rotate out). Verified ~40% flake rate before the fix; 8/8 isolated and 3/3 full-file runs stable after.

### Batch 8: Ops hardening

#### 14. `2c31e35` — fix(ops): fence worker takeover, own scratch dirs, useful persist errors, Windows lane

- **Finding:** F10 + review items 2/5/9
- **Worker fencing:** `heartbeat()` detects the token-scoped UPDATE affecting no row, clears the owned flag, returns false; the pump stops claiming work immediately. In-flight synchronous jobs still complete but no further claims happen. Deterministic two-owner takeover tests (fake stale heartbeat, second owner acquires, first owner's next beat reports deposal).
- **Scratch ownership:** Scratch dirs carry an `owner.json` pid marker (`claimScratchDir`, wired into the analysis decode path). The sweep keeps stale dirs owned by live processes (however old their mtime), sweeps dead-owner and legacy (marker-less) dirs, validates symlink containment against the resolved temp root, recognizes the render:check deck/phase-4 scratch patterns. Tests fake both time and owner state.
- **Persist errors:** `parseStoredJson` reports which stored shape failed, where (zod path), and how to recover (clone with replan) — the raw "invalid explanation" dead end is gone.
- **Windows CI:** 30-minute bounded lane with winget ffmpeg; covers paths, process spawn, SQLite locks, rename/publication, temp hygiene on non-native test files. No new platform support promise; full Linux/native lane unchanged.

### Batch 9: User-facing features

#### 15. `78d82e0` — feat: join inspector — one evidence view for a saved join

- **What:** `inspect_transition` (MCP) / `transition:inspect` (CLI) — one read-only evidence view for a saved join: stored treatment (type, duration, bars, target BPM, selection reason, F7 pair stamp, applied recipe), placed source windows for both sides (start/end, playback rate, the outgoing's overlap start in source coordinates), alignment provenance (offset, period, mode, onset-lock beats), the groove-gate numbers recorded at selection (gap, per-side means and measured bars, window positions, abstention reason), what the planner would choose for the pair today, and per-template alternatives with F6-eligibility blockers.
- **Why:** The review's #1 recommended next feature — everything a bad-join diagnosis needs in one call, built on every prerequisite (F1–F3 windows, F5 contracts, F6 parity, F7 pair identity).

#### 16. `addd775` — tools: audition-previews renders OLD/NEW A/B previews for the groove flips

- **What:** Renders the stored treatment and the fresh planner's choice on the same frozen windows for any pair, so only the treatment varies. Copied into `output/audition-YYYY-MM-DD/` with a listening sheet.
- **Why:** The review's variant-comparison concept, used manually throughout the calibration sessions.

#### 17. `812b3bb` — tools: audition script retries cancelled previews, skips missing-file pairs

- **What:** A raced claim or an aborted worker could cancel a fresh job (retry once settles it); a track marked missing from disk crashed the loop.

### Calibration from owner listening

#### 18. `d0dd876` — fix(planner): automatic bass swap requires decisive conflict (audition-calibrated)

- **What:** The old `groove < 0.0` trigger fired on rounding noise — ~10% of library pairs got automatic bass_swap from scores in ±0.2.
- **Evidence:** First A/B audition (6 pairs, frozen windows): all four automatic triggers sat in a −0.002..−0.207 groove-score band with no separation by outcome (a phrase_mix-preferring pair scored MORE negative than a bass_swap-preferring one). Library-wide distribution (173 distinct pairs): p10 −0.002, median 0.26, only 1 below −0.45. The designed kick/snare label-swap case scores ≈−0.95.
- **How:** Trigger raised to `PLANNER_BASS_SWAP_TRIGGER_GROOVE = −0.45`. Mild negatives stay phrase_mix; hand-liked swaps preserved via recipes. All 12 verdicts recorded as transition feedback on the exact preview renders.
- **Owner principle (verbatim in substance):** _phrase_mix is always better when it works — it preserves volume and keeps energy flowing; bass_swap fades the outgoing out too much before the incoming fades in, leaving a volume/energy dip._
- **Tests:** Partial label-swap fixture landing at ~−0.2 asserts phrase_mix; full swapped-backbone still asserts bass_swap + glide.

#### 19. `4128cb8` — format: prettier on service.ts (eslint --fix parens)

- **What:** `eslint --fix` added redundant parentheses that Prettier wanted removed — the two tools disagreed their way into a failed CI run.

#### 20. `d1831a2` — tools: verifier-suspect previews, bass-swap candidate list, pnpm fix

- **Verifier suspects:** Inspects + previews the deck verifier's candidate catches (Picton Blues → Hayling at ~100ms despite a 9ms stored offset; Tour → Under with a designed 8-beat onset-lock slip + measured sub-beat drift).
- **Bass-swap candidates:** Lists stored bass_swap joins whose score wouldn't meet the tightened bar and carry no liked feedback/recipe — 33 distinct pairs, 30 candidates, 1 still decisive.
- **`pnpm fix`:** `eslint . --fix && prettier --write .` — prevents the class of CI failure from #19.

#### 21. `4ba2458` — tools: narrow the liked-feedback type guard in the candidate list

- **What:** `feedbackRatingValueSchema` allows `number | "not_assessed"`, so the `overall >= 0.7` comparison needed a typeof guard.

#### 22. `d5dd500` — fix(render:check): deck probes time the kick band, not the full mix

- **What:** Full-band onset trains timed vocals and pads — the verifier's first two candidate catches were auditioned _perfect_ by the owner: labeled false positives.
- **How:** Probes now low-pass at 180 Hz before onset extraction (the `lowpass` helper from audio-diagnostics), keeping the kick (and the bass it lands on) as the timing authority — the same medicine the review prescribed for the DSP 3.12 broadband phase flag. Re-measured: both false positives clear, zero measured fails across all renders, accepted corpus stays 0-fail (6 review, 32 unmeasured — the sparser kick signal abstains more, which is the honest direction).
- **Why:** Vocal-heavy material skews the deck-to-deck offset measurement.

### Windows CI catches (the lane doing its job)

#### 23. `c5b2452` — fix(render): readiness resolves library roots the way the scanner does

- **What:** The scanner stores `realpath()`-expanded track paths, but render readiness compared against bare `path.resolve(config.libraryRoots)`. On GitHub's Windows runner (`os.tmpdir()` returns `C:\Users\RUNNER~1\...`), every track read as "outside the roots" and every render was refused.
- **How:** `assessReadiness` now uses `resolveLibraryRoots` — the same helper the scanner uses. Regression test renders a full job from a library whose configured root is a junction/symlink alias. Verified the test fails against the unfixed coordinator.
- **Why:** Any Windows user whose configured root contains an 8.3 short name would hit this on their real catalog.

#### 24. `50d86a4` — test(scanner): match the readdir mock against the realpath'd subtree

- **What:** The unreadable-subtree fixture's mock compared exact strings; on the runner, the scanner walks the realpath'd root (long form) while the test built the short form — the mock never fired.

### Continued feature work + calibration

#### 25. `0a83baa` — fix(render:check): deck-probe advisories never gate first-mix workflows

- **What:** Deck-probe verdicts varied with the ffmpeg build and their advisory entries landed in `checkRender.warnings` — the channel the first-mix workflow treats as fatal (RENDER_WARNINGS → OUTPUT_CHECK_FAILED), passing locally on Windows ffmpeg while failing on CI's Linux build.
- **How:** Deck-probe results now live ONLY on the join rows (`audioStatus`, `audioFindings`, `audioUnmeasuredReason`) until calibrated; the top-level warnings list keeps exactly its pre-verifier semantics.

#### 26. `a01c062` — tools: audition script pins to a plan, matches duplicate titles exactly

- **What:** The library has two tracks both titled exactly "Escape" — the fuzzy title matcher hit the wrong one. Now matches exact-title candidates first and checks all candidates during adjacency search.

#### 27. `2b214c0` — docs+tools: high-gear A/B round two — all three flips prefer the blend

- **What:** The owner A/B'd the High gear hour's three noise-era bass swaps — all three preferred phrase_mix. Verdicts recorded, the High gear plan's three joins flipped to phrase_mix on their frozen windows, v1 listen preserved (`high-gear-v1-perfect.flac`), re-rendered green.
- **Calibration tally:** 5 of 8 auditioned flips prefer the blend, 2 prefer the swap (both recipe-pinned), and the trigger score does not separate winners — confirming the architecture.

#### 28. `14bbfcc` — fix(planner): remixes share one family for plan dedup (owner verdict)

- **What:** "Rock It" (Sub Focus) and "Rock It - Wilkinson Remix" (Sub Focus, Wilkinson) landed in the same hour because the remixer credit split the family artist key.
- **How:** The family key now uses the primary artist (before the first collaborator comma) and a family-only title normalizer that strips named-remix suffixes and paren groups. Recording identity (`recordingKey`) is untouched: remixes stay distinct productions for history, feedback, and recipes.
- **Owner verdict:** "we can't have 2 Rock Its in the mix."

#### 29. `28a9b62` — fix(domain): dash-suffixed VIP/edit variants share the family too

- **What:** "Pool Hopping - VIP" didn't collapse with "Pool Hopping" because the dash-suffix stripper missed bare `VIP`/`edit` tokens.

#### 30. `c0129dd` — fix(planner): grid-suspect tracks stay out of the planning pool

- **What:** The DSP 3.12 diagnostics flag tracks whose stored grid disagrees with their own audio (`gridPhaseSuspect`), but nothing consulted the flag when building plans. The variety mix proved the cost: `canuhearmenow?` (55ms) and `Pool Hopping - VIP` (82ms) landed as aligned joins with **corroborated** 60–140ms misalignments — the stored-grid residual AND the deck-probe verifier independently agreed.
- **How:** `analysisToTimeline` carries `gridPhaseSuspect` through; the pool rejects such tracks (`GRID_PHASE_SUSPECT`).

#### 31. `5ecbcf0` — format: prettier on the audition script

#### 32. `1a0a875` — feat(planner): unmixable tag hard-excludes from the pool; quarantine tool

- **What:** The owner reported three songs as "not good in mixes" (joins fine, songs aren't).
- **How:** Verdict recorded as accepted hour feedback; tracks tagged `unmixable` + rating 1; physically moved to `Music/unmixable/`; rescanned. The pool rejects `unmixable`-tagged tracks unconditionally — no brief should have to opt out of an owner-recorded verdict. `quarantine-unmixable.mts` moves tracks + rescans.

#### 33. `2f0e887` — feat: variant comparison + surgical repair (batch 9 complete)

- **Variant comparison** (`compare_transition_variants` / `transition:compare`): renders the stored treatment + every other feasible aligned template for one saved join on the same frozen windows (comparable loudness). Per-variant: template, isStored, F6 feasibility, blockers, preview job ID. After previews finish, present listen files; record the owner's verdict per variant with `rate_transition`.
- **Surgical repair** (`repair_set_plan` / `plan:repair`): replaces a join's incoming track while preserving every other adjacency. Built on F7 pair-aware invalidation: only the changed pair is replanned; every other join keeps its stored treatment exactly. Protected transition IDs accepted for explicit preservation. Returns the updated plan + a surgical diff (changed join from/to, protected count, invalidated list).
- **Why:** The review's two highest-value remaining features — productizes the manual A/B flow used throughout the auditions and makes "repair join 7, keep these approved" a first-class command.

#### 34. `9dc9c2e` — test: repair fixture picks a spare track not already in the plan

- **What:** The replacement track was already in the plan on CI (different fixture resolution order) — the repair introduced a duplicate.

#### 35. `c86f24d` — fix(planner): grid-suspect exclusion is confidence-aware, not hard

- **What:** The hard grid-suspect pool exclusion from #30 blocked small libraries: the first-mix fixtures (2 MP3s) analyzed with suspect grids and the pool emptied, failing both integration tests on CI.
- **How:** The exclusion now only fires when `catalog.length >= PLANNER_POOL_MIN_TRACKS * 2` (enough alternatives to be selective). A small library admits suspect tracks rather than refusing to plan.
- **Result:** Both CI lanes went green — the first fully green run since the Windows lane was created.

#### 36. `98847da` — feat(planner): exact replay from a frozen planning context (feature 4)

- **What:** `replayFromPlanId` reuses the referenced plan's _persisted_ frozen context — its reference plans' track IDs, pairs, artist-use counts from the explanation — and its seed, so the same catalog + brief reproduces the same selection despite newer plans.
- **How:** The `createSetPlan` pipeline is extracted into a shared `createSetPlanWithHistory` helper. The replay path loads the referenced plan's explanation and feeds the frozen context directly, skipping live history resolution entirely. The replayed plan's explanation records `historyMode: "replay"`.
- **Why:** F8's acceptance: "replay with frozen context remains stable despite added/edited/deleted reference plans." Prerequisite for dependable "repair just this join" and fresh/replay UX.
- **Test:** Create plan A (seed 42), create plan B (seed 99), replay A — identical track selection to A despite B now being in the auto-history.

---

## Parallel Agent Commits (14)

#### 1. `f627a4c` — analyzer 3.12.0: grid phase + beat-phase content diagnostics

- **What:** The DSP analyzer gained a stored grid-phase scan (largest grid-vs-audio phase error across 30-second windows, `gridPhaseMaxErrorMs` / `gridPhaseSuspect`) and a beat-phase content histogram (`beatPhaseHistogram`, 20 bins per beat — bin 0 = on the beat, bin 10 = the off-beat 8th, bins ~7/13 = triplet positions).
- **Why:** Detects the "slightly off, drums don't line up" join class (verified on We Can Have It All, whose grid ran 93ms early against its own audio) and off-beat-dominated content (Seba's Snow blend region peaked at ⅓ and ⅔ positions) that reads as misaligned under straight material.

#### 2. `6bb6df1` — analyzer 3.12.1: phase scan on the kick+snare backbone

- **What:** The phase detector was rescoped to measure on the kick+snare backbone (the frequencies that carry the grid) rather than broadband, which was contaminated by hats, vocals, and pads.

#### 3. `01f9d37` — analyzer 3.12.2: phase detector requires a decisive win over the stored grid

- **What:** A suspect flag was only set when the alternative alignment decisively beat the stored grid — not just when any error was found. Prevents false positives from syncopated or triplet content that legitimately sits off the stored grid.

#### 4. `9fe8e51` — analyzer 3.12.3: phase detector accepts only sub-beat shifts

- **What:** The detector was further constrained to only flag constant sub-beat shifts (not whole-beat or bar-level offsets, which are phase-equivalent on the beat grid and the lock's territory).

#### 5. `75ee623` — docs: grid-phase detector calibration record (3.12.0–3.12.3)

- **What:** The full calibration record for the phase detector's evolution, including the synthetic offbeat-hat counterexample that drove the sub-beat constraint.

#### 6. `6fa6e88` — Update README.md

#### 7. `7b0f354` — feat(planning): harden pools, windows, and edits from the 2026-10 listening sessions

- **What:** Five listening-session hardenings in one commit: (1) pool rejects `tempoStability < 0.6` (PLANNER_MIN_TEMPO_STABILITY); (2) windows prefer drummed incoming heads and anchor dead intros on the drop; (3) quality fails ENTRY_BODY when a body can't host both join regions; (4) `fam:` keys deduplicate edition variants; (5) plan editor strips stale alignment pins on window edits.
- **Why:** Every unmixable track the owner verdicted (Half Light 0.175, Break The Cycle 0.131) measured unstable while paper metrics stayed clean; drumless entries and thin bodies were render-time surprises; "Heartbeat Loud" appeared twice via radio/extended variants; stale pins became audible flams.
- **Tests:** 11.

#### 8. `9c1f61e` — docs(mixing): record the 2026-10 listening-session findings

- **What:** The six validated failure signatures (unstable grids, drumless heads, gallop signature → bass_swap, plan-time body check, variant dedupe, editor gotchas) written into the repo's own planning rules, plus the `.cursor` mix-session rule.

#### 9. `c2c0310` — test: complete TimelineAnalysis fixture fields for windows-smoke

- **What:** The hardening test fixture omitted four required fields (`audioStartMs`, `audioEndMs`, `mixInMs`, `mixOutMs`). Vitest doesn't typecheck, so only the Windows-smoke CI job caught it. Fixed the fixture.

#### 10. `3657d31` — feat(planning): energy-death joins fail strict quality

- **What:** Shared `isEnergyDeathContinuity` predicate (valley > 3.5 with coexist < 9 — the measured boundary between the owner's complaints ≥3.69 and approved joins ≤2.90 or ≥10 coexist), wired into both the quality report and the planner's chain gate.
- **Why:** The recurring "energy dies" complaint was an aligned join whose outgoing fade rode a dying breakdown. The selection gate now reroutes before choosing the track.

#### 11. `6177176` — docs(rule): canonical session-offender registry and brief hygiene

- **What:** Canonical `data/session-offenders.json` (31 IDs with reasons) after discovering per-brief exclusion lists drift — one had silently lost six offenders. Also documented the `minRating` footgun.

#### 12. `8b99100` — fix(windows): stale manual intro cues no longer override drop anchoring

- **What:** Manual `intro_start` cues (from old audition tooling) were overriding drop anchoring unconditionally, landing mix-in at source 0 over dead intros. A cue now wins only where it lands on live material. Verified on the crate: Pathways and All Our Yesterdays proposals now anchor at drop−16 bars instead of source 0.
- **Tests:** 3.

#### 13. `8cd674d` — fix(planning): minRating excludes rated-bad, never unrated

- **What:** Old semantics rejected UNRATED tracks on any `minRating` — a footgun that forced hand-maintained exclusion lists. Now unrated pass, rated-1 excluded. Search deliberately keeps rated-only semantics ("show 4+ stars" ≠ "exclude known bad").

#### 14. `49d7369` — fix(validate): collapse systematic energy-arc deviations into one warning

- **What:** Every render carried 4–6 identical "energy 7 vs target 4.0" lines — all the same condition (pool lacks material as soft as the arc). ≥3 deviations in one direction now collapse to one summary naming the worst gap.

#### 15. `e976108` — fix(descriptors): melodicness spreads on real DnB instead of pinning at 0.013

- **What:** The DSP fix. Melodicness was a constant ~0.013 across all 642 tracks because a clarity gate real DnB never passes crushed keyConfidence to 0.001–0.02 — liquid mood presets could never work. Live-probed liquid vs heavy, rebuilt the formula on entropy-clarity + onset-suppressed peaks, bumped DSP to 3.13.0, re-analyzed the crate: now p10 0.10 / p50 0.26 / p90 0.63, top decile the genuine liquid material.

#### 16. `5117569` — test(analysis): pin the click-track analyzer version to DSP 3.13.0

- **What:** Trivial follow-through — the version pin in the click-track test needed the bump from the melodicness fix.

---

## Summary by review finding

| Finding                                         | Priority | Status                | Commit(s)                       |
| ----------------------------------------------- | -------- | --------------------- | ------------------------------- |
| F1: checker double-applies alignment offset     | P1       | ✅ Fixed              | `1bb16f4`                       |
| F2: inconclusive audio clears failures          | P1       | ✅ Fixed (both steps) | `1bb16f4`, `2cadaf6`, `d5dd500` |
| F3: groove gate reads pre-overlap material      | P1       | ✅ Fixed              | `0533c3f`, `d6508e6`            |
| F4a: frozen source identity                     | P1       | ✅ Fixed              | `1450f0c`                       |
| F4b: canonical evidence frozen                  | P1       | ✅ Fixed              | `e712e3c`                       |
| F5: descriptor schema drops fields              | P2       | ✅ Fixed              | `10dd494`                       |
| F6: proposals bypass groove fallback            | P2       | ✅ Fixed              | `d6508e6`                       |
| F7: moveEntry preserves old neighbor's settings | P2       | ✅ Fixed              | `1182a6f`                       |
| F8: automatic freshness unrecorded              | P2       | ✅ Fixed              | `2e9bcf0`                       |
| F9: freshness omits inputs, anchor stale        | P2       | ✅ Fixed              | `67d5de2`                       |
| F10: cleanup needs ownership                    | P2       | ✅ Fixed              | `2c31e35`, `d3cfec5`            |

## Summary by review feature

| Feature                                 | Status                                                           | Commit(s)                       |
| --------------------------------------- | ---------------------------------------------------------------- | ------------------------------- |
| 1. Join inspector + variant comparison  | ✅ Complete                                                      | `78d82e0`, `2f0e887`            |
| 2. Surgical repair with protected joins | ✅ Complete                                                      | `2f0e887`                       |
| 3. Confidence-aware safe mix zones      | ✅ Track-level done (stability + grid-suspect + unmixable gates) | `7b0f354`, `c0129dd`, `1a0a875` |
| 4. Replay/fresh/discovery controls      | ✅ Replay done                                                   | `2e9bcf0`, `98847da`            |
| 5. Similar approved treatments          | Data ready (18 recorded ratings); not yet built                  | —                               |
| 6. Vocal-overlap awareness              | Not started (experimental)                                       | —                               |

## Additional work items from the review

| Item                                | Status                                                                 | Commit(s)                       |
| ----------------------------------- | ---------------------------------------------------------------------- | ------------------------------- |
| 1. Extraction by responsibility     | Parked (lint hotspots remain; fold into batches)                       | —                               |
| 2. Persistence boundaries           | ✅ Useful errors for plan reads                                        | `2c31e35`                       |
| 3. Centralized coordinate contracts | ✅ `placedIncomingOverlapStartMs` documents the manifest contract      | `1bb16f4`                       |
| 4. Decoder normalization parity     | Parked (needs cross-format fixtures)                                   | —                               |
| 5. Worker fencing                   | ✅                                                                     | `2c31e35`                       |
| 6. Engine/policy identity           | Partially (policyVersion for variety; engine identities frozen in F4b) | `2e9bcf0`, `e712e3c`            |
| 7. Native cancellation coverage     | Parked                                                                 | —                               |
| 8. Living documentation             | ✅ 7+ docs updated                                                     | Multiple                        |
| 9. Windows smoke CI                 | ✅ Lane green (caught 2 real bugs + 1 test bug)                        | `2c31e35`, `c5b2452`, `50d86a4` |

## Implementation review follow-up - 10 October 2026 (findings R1-R14)

Fixes for the 10 October implementation review, in commit order:

| Finding                                                      | Status                                                                                                                                   | Commit(s)                       |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| R1: protected repair invariant + honest diff                 | Fixed                                                                                                                                    | `f4b774d`                       |
| R2: `transition:compare` CLI worker policy                   | Fixed                                                                                                                                    | `f4b774d`                       |
| R3: buildEntries overrides resolved cue placement            | Fixed (scoped: aligned-join mix-in + plannedStart; mix-out keeps manual cue - Linux first-mix integration rejected the full swap)        | `700b5c4`, `a4bfe84`            |
| R4: edited windows skip realignment (recipeVersion re-stamp) | Fixed                                                                                                                                    | `700b5c4`                       |
| R5: deck-probe coordinate mismatch                           | Fixed                                                                                                                                    | `f4b774d`                       |
| R7: recentArtistUses persisted for all history modes         | Fixed                                                                                                                                    | `f4b774d`                       |
| R8: execution SHA check reuses stale enqueue hash            | Fixed (execution reads bytes; freeze surfaces hash failures)                                                                             | `12e0b93`                       |
| R9: frozen absence falls through to live evidence            | Fixed (presence-based maps, canonical owns nulls, frozen keys for clash check)                                                           | `91b9d2d`                       |
| R10: workflow freshness vs dspInputIdentity                  | Fixed (shared dspFreshness decision; pending+missing-stage rows selected stale)                                                          | `3c52758`                       |
| R11: grid-suspect pool size switch                           | Fixed                                                                                                                                    | `f4b774d`                       |
| R12: takeover does not fence completion                      | Fixed (claimed_by migrations 022/023; fenced markSucceeded/markFailed across render/analysis/enrichment; deposed owners discard results) | `e608f62`, `ab577ad`, `8d5e1a4` |
| R13: PlanExplanation.edited schema drift                     | Fixed                                                                                                                                    | `f4b774d`                       |
| R14: comparison feasibility on fresh windows                 | Fixed (savedWindow context; labeled comparison context incl. MCP schema)                                                                 | `ec89457`                       |

Remaining from the review:

| Item                                                                                         | Status                                                                                                                              |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| R6: verifier scope naming/status consistency + recalibration after R5                        | Open - re-run `audio-verifier-calibrate.mts` against the library, then reconcile scope names and off/skipped/decode-failed statuses |
| R2 remainder: per-variant lifecycle state + partial-success exit behavior in the compare CLI | Open                                                                                                                                |
| R7 remainder: replay-of-replay stability, eligibility paging before the 64-plan window       | Open                                                                                                                                |
| Single frozen comparison-context identity across variant previews                            | Open (R14 labeled the context; previews still freeze per-variant)                                                                   |
| Documentation reconciliation (9 items)                                                       | Open                                                                                                                                |

### Deck-verifier recalibration after R5 (10 October 2026)

Re-ran `audio-verifier-calibrate.mts` over 8 renders (4 owner-accepted) with the
probe-coordinate fix in place. Accepted-listen joins: 98 - pass 39, review 21,
fail 0, unmeasured 38. Zero false fails; the advisory "review" verdicts are
measured drift swings (20-92 ms) on joins the owner accepted by ear, so they
stay advisory per the gate-promotion rule. Coverage improved versus the
pre-R5 run (retained grids no longer starve the 32-bar midpoint probe).
Remaining R6 work is naming/status consistency, not measurement.

## Review follow-up completion - 11 October 2026

Final commits closing the review remainder:

| Item                                                                                                                       | Commit               |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| R2 remainder: per-variant lifecycle + partial-success exit (CLI/MCP/service)                                               | `d6af596`            |
| R6 remainder: source-deck scope naming, per-mode unmeasured reasons, audioVerification block                               | `42d915e`            |
| R7 remainder: eligibility-aware history paging (SQL), replay-of-replay stability test                                      | `c57ebaf`            |
| Doc batch 1: scoring/mixing policy ownership, rendering verification semantics                                             | `976c7d9`            |
| Doc batch 2: README start-here, active-backlog governance, architecture qualifications, agent rules, followups corrections | `e447fc9`, `e1e49a7` |
| Doc batch 3: cli compare semantics, session-script triage to experiments area                                              | `d53bfbf`            |

CI note: the MCP first-mix integration (`apps/mcp-server/test/first-mix.integration.test.ts`)
flaked on the Linux lane three times on 10 October (RENDER_WARNINGS + OUTPUT_CHECK_FAILED);
reruns of the same commits are green and a previously-green commit also re-ran green, so it is an
intermittent Linux-runner failure, not a regression. The test now dumps the check-stage detail
(job warnings + full check result) when the workflow does not succeed (`bf7a4a4`), so the next
occurrence is diagnosable from the log. Follow up if it recurs.

Still open beyond the review: the single frozen comparison-context identity spanning variant
previews (R14 labeled the context; previews freeze per-variant), and the lint-hotspot
responsibility extraction the review scopes to "while changing them".

### Final engineering items - 11 October 2026

| Item                                                                                                                                                                                                      | Commit    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| Single frozen comparison-context identity across variant previews (R14 completion; tolerant freeze preserves per-variant readiness failures; CLI --wait reports measured loudness per variant)            | `4266403` |
| Lint-hotspot extraction: render/deck-probe.ts (coordinator 2,366 -> 2,211) and service/inspection.ts (service 1,534 -> 1,239), both behind the existing suites; DSP 3.13 files left to the parallel agent | `4266403` |

Both CI lanes green on `4266403`. The Linux MCP first-mix flake did not recur;
its in-test diagnostics remain armed. Nothing from the 10 October review or its
remainder list is open; future work returns to the feature shortlist (similar
approved treatments, vocal-overlap awareness) and opportunistic gray-zone
calibration.

## 11 October review - Batch A complete (11 October 2026)

| Finding                                                                                                                        | Status | Commit(s)                                  |
| ------------------------------------------------------------------------------------------------------------------------------ | ------ | ------------------------------------------ |
| S1: invalidated joins never carry recipeVersion; transition/rate edits invalidate neighbors                                    | Fixed  | `34c32b1`, `4fa56af`                       |
| S2: manual mix-out cues advisory; resolved window wins on aligned joins                                                        | Fixed  | `59ce6d0`                                  |
| S3: replacement re-derives rates (pin/derived split, migration 024), edited marker, effective diff, no-op + atomicity          | Fixed  | `590f9dc`, `10c3fa6`, `f6dcd93`, `58956bd` |
| S6: one base-eligibility predicate for the suspect policy; strict threshold; pins cannot resurrect unmixable                   | Fixed  | `f9907b3`                                  |
| S7 stage 1: saved rates validated after selection + effective-tempo agreement; overlap-start fallback; actual duration honored | Fixed  | `25d9296`                                  |
| Linux first-mix flake root cause: listen-copy dither over ceiling; bounded compensation re-encode, gate unchanged              | Fixed  | `518bb9b`                                  |

Both CI lanes green on `58956bd`. Remaining: S7 unified-context remainder folded
into S8/Batch B (frozen musical eligibility vs live availability); Batch B (S4
aggregate CLI success, S5 side-effect fencing, S8 cache identity); Batch C (S9
corpus); Batch D (automatic selection).

## 11 October review - Batch B core complete (11 October 2026)

| Finding                                                                                                                                                                                | Status | Commit(s)            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | -------------------- |
| S4: aggregate CLI success over every attempted variant; cache-hit lifecycle preserved at enqueue; wait errors classified                                                               | Fixed  | `3c17d6e`            |
| S8: previews + comparison freeze FRESH full hashes (stale cache-key hit closed); comparison freezing strict - no weak legacy request for new work                                      | Fixed  | `45e2311`            |
| S5: authoritative cross-process claim predicate (isClaimCurrent) wired at analysis/enrichment evidence writes and the shared-name listen publication; graceful close is not claim loss | Fixed  | `ba2855c`, `ff91a1b` |

Both CI lanes green on `ff91a1b`. Deliberately open in Batch B: two-runtime
delayed-native-process publication trials and the scratch-lifecycle remainder.
Batch C (S9 corpus: cold-start plans, unseen-pair holdouts, negative controls)
and Batch D (automatic selection) follow.

## 11 October review - Batch C complete (11 October 2026)

| Finding                                                                                                                                                                                                                                        | Status    | Commit(s) |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------- |
| S9 stage 1: probe verifies source identity against the frozen hash before measuring; full measurement (intervals, onset/locked counts, offset, drift halves, confidence) exposed per join; attempted vs measured coverage in audioVerification | Fixed     | `353ee85` |
| S9 stage 2: audio regression corpus - synthetic negative controls (aligned, 40/80/140 ms, whole-beat, half-beat, drift, sparse) through the real renderer, with report + false pass/fail/abstention/coverage/runtime summary                   | Delivered | `f21a019` |

Corpus baseline: 4 true positives (40/80/140 ms + drift, measured offsets
accurate), 2 true negatives (aligned, whole-beat phase equivalence), 1 honest
abstention (sparse), and ONE REAL FINDING: a half-beat offset (172 ms) falls
outside the own-grid +-100 ms lock window - the verifier abstains (false
pass). Documented in beatmatching-followups.md as the bar-phase blind spot;
the corpus keeps the case to measure the eventual fix.

Both CI lanes green on `f21a019`. Remaining: Batch B tail (delayed
native-process publication trials, scratch lifecycle), Batch D (automatic
selection: overlap measurement, alternative evaluation, weak-join recovery,
generalization - all gated on this corpus), and the documentation task.

## 11 October review - Batch D started (11 October 2026)

| Item                                                                                                                                              | Status    | Commit(s) |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------- |
| D step 3 (recovery tier 1): whole-phrase window shift on structural conflict before crossfade; explicit windows pinned; shift provenance recorded | Delivered | `f2121ff` |

Both CI lanes green on `f2121ff`. Batch D steps 1-2 (overlap measurement,
alternative treatment/window evaluation beyond the structural case) and step 5
(generalization evaluation on held-out automatic plans) remain, gated on
running the corpus against real library material for a baseline.

## Linux MCP first-mix flake - RESOLVED (12 October 2026 update)

Root cause FOUND and FIXED (was tracked as "intermittent, root cause unresolved"):
the 16-bit DITHERED listen copy measured -0.90 dBTP against the -1.00 ceiling on
master mixes that legitimately sat at the ceiling - dither noise, not a loudness
defect. The listen was withheld and first-mix failed OUTPUT_CHECK_FAILED, only on
Linux because the fixture mix's peak sat closest to the ceiling on that lane's
measurements. Fix `518bb9b`: one bounded compensation re-encode before the dither
stage; the published copy must still measure within the ceiling (gate unchanged),
the exact CI numbers reproduced in the regression test, and every subsequent CI
run on both lanes is green. The in-test diagnostics that captured the numbers
remain armed.

## 11 October review - Batch B tail and documentation complete (12 October 2026)

| Item                                                                                                                                                                                           | Status    | Commit(s) |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------- |
| S5 publication trial: two runtimes, delayed listen encode through the real boundary, takeover mid-encode, no shared-artifact clobber; verifyStaged claim check closes the during-encode window | Delivered | `5d86db0` |
| Documentation reconciliation: single active-plan pointer (11 Oct review), truthful status headers, flake root cause recorded resolved, listen dither contract in rendering.md                  | Delivered | `17e0fce` |
| S12/F10 scratch lifecycle: planning/render/analysis fixtures close AND remove their roots (verified no temp accumulation)                                                                      | Delivered | `19bef39` |

Both CI lanes green on `19bef39`. Remaining from the 11 October review: Batch D
steps 1-2 (broader alternative evaluation) and step 5 (held-out generalization),
both gated on a real-library corpus baseline; and the optional approved-join
library features explicitly deferred by the product direction.

## 12 October review (T1-T8) - first delivery tranche (12 October 2026)

| Finding                                                                                                                                                                                                                                                                          | Status       | Commit(s)            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------- |
| T8 build gates: runner result contract, unused import, template types                                                                                                                                                                                                            | Fixed        | `f63be76`            |
| T1: window recovery in source time; measured-evidence-only recovery; re-baked alignment + cleared stale provenance (170/178 BPM regressions at <5 ms bar distance; unknown evidence crossfades)                                                                                  | Fixed        | `929f29e`            |
| T4: applyTransition stamps the pair identity so jointly-resolved rates survive rebuilds (0.98 regression verified pre-fix)                                                                                                                                                       | Fixed        | `8c2bf01`            |
| T2 first tranche: claim predicate gates EVERY analysis/key/enrichment evidence write after the expensive work; delayed-loudness takeover trial green pre-fix-failing                                                                                                             | Fixed        | `8bd6d76`            |
| T3 first tranche: listen publication checks the claim AFTER measurement, immediately before publish (encode + verification windows closed; check/rename race and cross-process protocol remain)                                                                                  | Fixed        | `8bd6d76`            |
| T6: abstention stays out of measuredJoins (attempted/measured gap is the visible abstention)                                                                                                                                                                                     | Fixed        | `6b8f23e`            |
| T5 first tranche: saved windows validate exact fit - no silent clamping into a different interval (both reproduction shapes reject)                                                                                                                                              | Fixed        | `6b8f23e`            |
| T8 pilot investigation: both failed-check cases traced to bar-mode sub-bar geometric offsets WITHOUT onset-lock corroboration (-298/-634 ms); All Fall Down also rides a 0.6-confidence reference-locked grid. Follow-up named in beatmatching-followups; NOT a threshold change | Investigated | `25e4d2c`            |
| T8 runner: WAL-safe SQLite backup snapshot, copied-job/owner clearing, full join provenance in the report                                                                                                                                                                        | Fixed        | `25e4d2c`, `5ee9ddb` |

Both CI lanes green on `5ee9ddb`. Open: T2/T3 full transactional boundary +
cross-process publication protocol + preview cache path; T5 resolved-context
remainder; T7 processed-deck corpus + taxonomy fixes; Batch D steps 1-2/5.

## 12 October review - second delivery tranche (12 October 2026)

| Finding                                                                                                                                                                                                                                                                                                                                                                                            | Status    | Commit(s)            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------------------- |
| T3 cross-process publication: publishUnderClaim (BEGIN IMMEDIATE claim check + rename atomic w.r.t. the job row); child-process race trial proves no interleaving; deposed publish skips, winner bytes survive                                                                                                                                                                                     | Delivered | `81f18ec`, `32be9b9` |
| T7 processed-deck corpus: rendered-master overlap vs projected output grid; calibrated offsets; bimodal-aware detection; post-preparation negative controls; explicit taxonomy; unique reports. Baseline 3 TP / 2 TN / 0 escapes, plus ONE REAL FINDING: unequal-rate stretch measures +24.8 ms off-grid under a pinned zero offset (possible uncompensated stretch latency) - recorded, not tuned | Delivered | `d85b86e`            |

Both CI lanes green on `d85b86e`. Open in T2/T3: the full transactional
persistence boundary (writes still gate per-write, not in one transaction) and
the preview cache-key publication path (content-identical by construction but
unguarded). Open in T7: per-deck stem capture for attribution, final-blend
boundary/dynamics checks, source-suite taxonomy alignment, and the
stretch-latency investigation the new finding names.

## 12 October review - third delivery tranche (12 October 2026)

| Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Status       | Commit(s)            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------- |
| T7 stretch-latency investigation: direct ffmpeg measurement - rubberband adds ZERO latency vs its own stretched grid; atempo adds +12.8 ms group delay. Preferred rubberband path clean; the atempo FALLBACK shifts stretched decks late. Follow-ups named (engine in manifest / atempo compensation / per-deck stems)                                                                                                                                                                                     | Investigated | `bdfc472`            |
| T7 source-suite taxonomy: labels aligned 1:1 with the processed-deck corpus (DEFECT-ESCAPE for escaped defects, FALSE-ALARM for clean-audio verdicts, INFRASTRUCTURE-ERROR for machinery); abstentions split by expectation; measured offsets asserted against injected (phase-reduced, 10 ms) and drift against injected tempo error; unique report filenames. New finding surfaced: shift-140 measures 123.1 vs 140 injected (-16.9 ms, coverage 15/64) - offset estimator under-reports at large shifts | Delivered    | `c8b20f9`            |
| Docs reconciliation landed: the 12 October review itself committed (had been untracked while commits referenced it); README pointer flipped to it; 11 October review marked HISTORICAL; processed-deck hardening-session intermediates retained as evidence                                                                                                                                                                                                                                                | Delivered    | `f94ac07`, `c81ac88` |

Both CI lanes green on `c81ac88`. Open: T2/T3 transactional boundary and
preview cache path; T5 resolved-context remainder; T7 per-deck stems,
final-blend checks, atempo manifest/compensation, shift-140 measurement bias;
Batch D steps 1-2/5.

## 12 October review - fourth delivery tranche (12 October 2026)

| Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Status    | Commit(s) |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------- |
| T7 stretch-engine attribution: corpus records per-case manifest engines; all three stretch paths measured directly (rubberband filter + R3 CLI clean, atempo -14.2 ms) - engine latency EXCLUDED as the unequal-rate cause; earlier atempo inference corrected in followups                                                                                                                                                                                                                                                                                                                                         | Delivered | `2dd32fb` |
| T7 ROOT CAUSE + FIX: unequal-rate corpus finding resolved as (1) corpus fixture phase error (inStart now at the incoming own bar) and (2) REAL renderer defect - band graph anchored the incoming at the CLI-spliced outgoing boundary instead of the planned timeline under rateRegionsVersion 2, flammed PINNED placements (recipeVersion 1) by overlap*(rate-1) (~127 ms). Fix anchors delay + fade origin at incoming.timeline - outgoing.timeline (failing-first graph test; corpus 0.5 ms/0.0 drift TRUE-NEGATIVE; real-library baseline offsets IDENTICAL pre/post, proving planner-healed plans unaffected) | Fixed     | `06371da` |
| Attribution tooling: unequal-rate-attribution.mts (manifest-vs-audio placement attribution, invocation dump, isolated CLI splice replication)                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Delivered | `06371da` |

Both CI lanes green on `06371da`. Real-library baseline now 14 joins /
9 pass / 4 review / 1 fail - the flagged ones are the known pilot
signatures (sub-bar geometric offsets without onset-lock), still open
planner-side. Open: T2/T3 transactional boundary and preview cache path;
T5 resolved-context remainder; T7 per-deck stems (moot for this finding,
still useful for future attribution), final-blend checks, atempo fallback
compensation, acrossfade boundary note; pilot sub-bar geometric offsets;
Batch D steps 1-2/5.

## Quality roadmap - Stage A, first tranche (12 October 2026)

Backlog pointer: docs/plans/quality-roadmap-2026-10-12.md (ACTIVE HANDOFF).

| Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Status    | Commit(s)                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------- |
| Roadmap + follow-up findings landed; README points at the roadmap; sparse-incoming fixture no longer claims an uninjected offset (Q07 fixture truth)                                                                                                                                                                                                                                                                                                                                                                                     | Delivered | `99a826a`, `f63967c`, `8a371a5` |
| Q01 first slice: publishUnderClaim no longer holds a transaction across the awaited publication. Row-level publish guard (migration 025); unrelated same-connection writes survive failed publication (failing-first, verified red as reproduced); same-process cancellation declines mid-publication; markCancelled/failRunningAsInterrupted respect/sweep the guard; T3 cross-process trial upgraded to the guard-respecting competitor (child write affects ZERO rows mid-publish, may act only after; winner bytes intact both ways) | Fixed     | `dd35263`                       |
| Q03/Q08 focused fix: version-2 preview incoming anchor now piecewise (slicePreview returns incomingTimelineStartMs = sliced outgoing OUTPUT length - overlap); whole-window division removed from the caller. Failing-first at the roadmap's exact numbers (11,097.899326 red -> 11,034.483 green); v1 behavior unchanged                                                                                                                                                                                                                | Fixed     | `ce79212`                       |

Both CI lanes green on `ce79212`. Open in Stage A: Q01 remainder
(generation-owned staging paths, cache-entry publication, one-transaction
analysis commit), Q02 identity + the reproduced in-flight anchor-revision
race, Q09 early capability/docs, Q07 exit/calibration/assertion gates.

## Quality roadmap - Stage A, second tranche (12 October 2026)

| Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Status    | Commit(s) |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- | --------- |
| Q02 reproduced anchor race closed failing-first: analysis captures an input revision (beat anchor, fingerprint observed at prefetch-queue time, manual/published reference BPM) before the expensive work; superseded results are discarded unwritten and retried once under current inputs (fresh decode when the file changed); the DSP stage identity/fingerprint are stamped from the CAPTURED revision, never reread post-computation. Roadmap repro (anchor null->100 during loudness window) verified red (stored beatAnchorMs null, stale scope excluded) then green (re-analyzed under anchor=100, genuinely current) | Fixed     | `612a47b` |
| Q07 harness gates: both synthetic corpora now exit with documented codes (2 infra / 3 unexpected escape-or-alarm / 4 numeric / 5 calibration), record the gate decision in the report, fail calibration explicitly (no silent zero-bias fallback), retain raw uncalibrated medians, and enumerate KNOWN_FAILURES explicitly (source: half-beat abstention, shift-140 under-reporting) instead of accepting red outcomes globally. Verified live: processed exits 0 clean; source exits 0 with both known failures recorded                                                                                                     | Delivered | `cee0541` |

Both CI lanes green on `cee0541`. Remaining Stage A: Q01 staging/cache
remainder + one-transaction analysis commit; Q02 strong content identity
and decode canonicalization; Q09 preflight/docs; wider Q07 report-schema
versioning and CI wiring.

## Quality roadmap - Stage A, third tranche (12 October 2026)

| Finding                                                                                                                                                                                                                                                                                                                                                                                                         | Status    | Commit(s)   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ----------- |
| Q01 item 3 (DSP path): claim check + captured-input revision check + every evidence write (result, metadata, cues, stage stamp) commit under ONE synchronous withTransaction; the stage stamp moved from the job loop into the commit. Verified by existing regressions (Q02 anchor race, T2 straddling, prefetch pipeline) + full suites - boundary hardening per roadmap, behavior unchanged except atomicity | Delivered | `8e210fe`   |
| Q09 early capability check: preflight.check() validates standalone R3 BEFORE scan/analysis/planning with an actionable RUBBERBAND_REQUIRED error (shared rubberbandReady() with checkPlan so the gates cannot disagree); fake runner answers the R3 probe; forced-failure test covers the early error + ready=false                                                                                             | Delivered | `8e210fe`   |
| Q09 docs: README reading order now starts with the first-mix guide; Rubber Band described as required-by-default (bundled) instead of optional                                                                                                                                                                                                                                                                  | Delivered | this commit |

Both CI lanes green on `8e210fe`. Remaining Stage A: Q01 staging/cache
remainder; Q02 strong content identity + decode canonicalization; Q09
Windows bootstrap recipe + config initializer; wider Q07 report-schema
versioning and CI wiring.

## Quality roadmap - Stage A, fourth tranche (12 October 2026)

| Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Status    | Commit(s) |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------- |
| Q02 strong content identity (migration 026): DSP stages carry the full-file SHA-256 + stat observed at analysis time; captured in the input revision, re-verified immediately before the commit transaction (hashing outside the Q01 boundary), stamped with every evidence write. Freshness gains a stat-assisted strong tier: trust while size/whole-ms mtime match, re-hash on drift, stale on mismatch, stat refreshed on unchanged bytes (moves do not re-analyze). Legacy rows stay weak until upgraded. Failing-first verified (stage contentHash null pre-fix); mid-byte edit with preserved weak fingerprint now re-analyzes | Delivered | `7c4f269` |

Both CI lanes green on `7c4f269`. Q02 remainder: strong tier in stale-scope
selection and workflow scheduling (explicit-track path covered), decode
canonicalization, always-rehash verification mode.

## Quality roadmap - Stage A, fifth tranche (12 October 2026)

| Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Status    | Commit(s) |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------- |
| Q02 remainder (selection/scheduling): statDriftedTrackIds() - a synchronous, hashing-free stat pass - unions strong-identity stat drift into the stale scope; strongStale() extracted and shared; the mix workflow consults it after the weak contract, so mid-byte edits send the workflow back to analysis instead of planning on a stale grid. Failing-first verified with keyAnalysis off (pre-fix: "No tracks to analyze"; post-fix: selected and re-analyzed) | Delivered | `b949400` |

Both CI lanes green on `b949400`.

| Q01 item 2 (preview/cache slice): previews render to job-owned cache/previews/staging/{job.id} (all intermediates derive from it); the shared cache entry is created only by a publishUnderClaim rename before markSucceeded; a finally sweeps the staged artifact + derived intermediates on every exit. Failing-first contract test verified (render target WAS the shared cache path pre-fix; deposed owner leaves no entry and staging is swept) | Delivered | `830213d` |

Both CI lanes green on `830213d`. Stage A remaining: crash-recovery
semantics for renamed-but-unrecorded artifacts; decode canonicalization +
always-rehash mode (Q02); Windows bootstrap + config initializer (Q09);
Q07 report-schema versioning and CI wiring.

## Quality roadmap - Stage B opening (12 October 2026)

| Finding                                                                                                                                                                                                                                                                                                                                                                            | Status    | Commit(s) |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------- |
| Q03 slice 1: versioned ResolvedJoinContext contract in domain (schemaVersion 1, policyVersion-gated rules) with explicit resolved/unresolved outcomes; geometry validated through the renderer's own piecewise rate map; stable unresolved reasons; unknown stays unknown (null confidence/coverage/derived gain); bounds overruns are outcomes, never clamps. Nine contract tests | Delivered | `13b8565` |
| Listening evidence (owner verdicts are the calibration authority): two post-fix full renders judged "very good" - 35-track and 21-track sets on the R3 CLI path with multiple unequal-rate joins (0.9943/1.0058/1.0116), i.e. exactly the geometry class the boundary-anchoring fix repaired. First owner listening signal after the renderer corrections                          | Evidence  | -         |

Both CI lanes green on `13b8565`. Q03 next slices: timeline stamps the
contract at resolution; freeze validates feasibility against it; the
renderer consumes it as the join authority (retiring recipeVersion as
the alignment-validity flag).

| Q03 slice 2: the timeline STAMPS the resolved-join contract at resolution (pre-generated pair ids, exact next-entry anchor, piecewise-validated geometry, alignment from the resolved window, evidence fingerprints/analyzer identity, gain provenance; unresolved outcomes recorded with stable reasons; invalidation strips stale contracts) and the renderer HONORS it as join authority (contract-only joins pin placement with no recipeVersion). Retirement test proves discrimination: off-grid incoming stays pinned under a contract-only join; the same plan without resolution evidence is healed by render-time alignment. Adoption keeps recipeVersion as the legacy equivalent; repo-wide lint narrowed two parameter stringifications the widened bag exposed | Delivered | `7051cd8`, `39847df` |

| Q03 slice 3: freeze/comparison validates the stored variant against its stamped contract (resolvedJoinStillFits; drifted entries → infeasible with the drift reason, nothing enqueued - failing-first verified) and recipeVersion is FULLY RETIRED as the alignment-validity flag: migration 027 upgrades stored plans to stamped contracts (unresolvable legacy pins record their honest reason and re-align), buildEntries no longer stamps the flag, the renderer recognizes ONLY the contract, the plan editor strips the contract with the pins on geometry edits, and the corpus tools pin via contracts (verified live: identical measurements, gate exit 0). recipeVersion remains only as legacy report observability | Delivered | `bf9a4c3`, `b1c8736` |

| Q05 known-failure diagnostics: both pilot signatures FROZEN (tools/reports/known-failure-diagnostics-2026-10-12.json) before the policy change; bakeWindowAlignment now reduces uncorroborated geometric offsets to their sub-beat residual unless they are near-exact beat/bar multiples (uncorroboratedGeometricOffsetMs, 10 ms tolerance; failing-first synthetic equivalents + near-multiple control). Real-library validation: -634 REPAIRED (probe passes); -298 reduces -298 -> +47 as predicted but its +108.3 probe error is the incoming's 0.6-confidence reference grid mislabeled against its own audio - root-caused as grid quality with a named follow-up. Baseline 10 pass / 3 review / 1 fail (was 9/4/1) | Delivered | `28ed558`, `2f97a35` |
| Q08 acrossfade parity: buildAcrossfadeFilter anchors each join at the PLAN when deck timelines are present and the accumulated file boundary differs >2 ms (equal-power fade pair + adelay + amix; running lengths for 3+ chains); boundary acrossfade kept within tolerance so planner geometry is untouched. Failing-first graph tests pin both branches | Delivered | `28ed558` |

| Q05 pilot-298 refinement: stored evidence shows the DSP whole-track gridPhaseMaxErrorMs is 25 ms (NOT suspect) while the join-local probe measures 108 ms - a global-vs-local trust gap; bars carry per-BEAT amplitudes only (no sub-beat phase), so join-local grid verification needs NEW per-interval evidence emission (Q05 local-confidence slice, deliberately not rushed). Probe offsets are beat-wrapped, explaining the identical reading across the one-beat bake change | Investigated | diagnostic record |
| Q04 slice 1: time-indexed loudness measurement foundation - parseEbur128Series (per-100 ms momentary/short-term, silence null, derived hop), measureLoudnessSeries (streamed stderr bypassing the 32 KB tail bound, 200k-frame cap), parser tests, live validation on a real track (2935 frames, -13.6 intro building to -6.7) | Delivered | `9de46fb` |

| Q04 slice 2: TimeIndexedLoudness storage contract (domain schema, silence-as-null, coverage, median/p10/p90, identity fields) + migration 028 track_loudness keyed by track with the Q02 strong content hash + analysis population (the ebur128 pass is now measureLoudnessSeries - same subprocess, parsed to its series; the row commits inside the Q01 transaction; values quantized 0.1 LUFS; integrated/peak summary unchanged). Fake runner carries per-frame lines; population verified failing-first then green (frameCount 4, coverage 0.75, summary agreement, 64-hex content hash) | Delivered | `f682326` |

| Q04 slice 3: windowShortTermLoudness (representative short-term over a source window of the series; silent-only windows null) + solveSetGains (joint attenuate-first solver: fewest-infeasible, then least-total-boost, then least-residual; -6..+3 policy with peak-capped boosts; unknown passthrough). The reproduced levelMatchGainDb(-16,-10) 5.9 LU failure pinned as the decisive test - the solver closes it with zero boost. Advisory report tool (loudness-plan-report.mts) measures a stored plan's body windows live and prints current vs proposed gains; first run on the owner's 35-track "Full throttle": all bodies at coverage 1.00 spanning ~5 LU, solver picks the quietest body as reference, all-attenuation proposals (0.1-2.7 dB), honest residuals where the -6 floor binds (up to 3 LU). Nothing written to the catalog - owner auditions before the gain policy flips | Delivered | `9d68361`, `5153a65` |

## Q04 audition artifact (13 October 2026)

| Item                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Status           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Body-gain A/B variant of the owner's 35-track "Full throttle" plan rendered for owner audition: solver gains (reference -7.4 LUFS, all 35 entries attenuated 0.1-2.7 dB, zero total boost) applied to a named clone, rendered through the normal full pipeline, published as output/renders/full-throttle-body-gain.flac + -listen.flac (785/455 MB). Original plan untouched. Owner verdict pending - the calibration evidence for the gain-policy flip | Awaiting verdict |

| Q04 audition verdict (owner, 13 Oct): no audible difference between the original and body-gain variant at matched volume. Data: whole-track vs body disagreement median 0.6 LU (max 1.5) on the owner's material; per-join relative policy change median 0.9 dB (max 2.6) - at/below JND. Decision recorded: keep whole-track as default, solver reserved for outlier correction (>2 LU disagreement class), per beatmatching-followups | Verdict recorded | - |

| Q04 wiring (18 Oct): section loudness joined the planner - TimelineAnalysis.bodyShortTermLufs (series median over valid frames) flows from service.toTimeline and compatible-tracks; join scoring (joinLevel, 3 LU grace) prefers the body value over whole-track integrated for both planner candidates and compatible-tracks; buildEntries keeps whole-track as the gain DEFAULT with the calibrated >2 LU outlier guard (set reference from the same guarded values). Failing-first verified for passthrough and guard; full catalog suite green (450) | Delivered | `d5f63a6` |

| Q04 owner decision (18 Oct): the 2 LU gain guard is REMOVED - the section-aware body value is the gain input whenever a series exists (set reference from the same inputs; integrated = fallback only). Safety: the Oct 13 A/B already covered the envelope (full solver gains, inaudible, sub-1.5 dB shifts). Failing-first verified (sub-threshold case flips +0.5/-0.5 -> 0/0; integrated-only fallback unchanged); suites green (553). Existing tracks adopt body gains as they are re-analyzed | Delivered | `dee3ff8` |

## Loudness continuity: L00-L06 (19 October 2026)

Source plan: `docs/plans/dnb-crate-review-and-next-steps.md` (Part II, the 19 October incident
investigation). Dependency order followed: L00 first; L01/L02 independent; L03 after L02;
L04 after L01/L03. Gates per commit: targeted tests, then full suite, per-package typecheck
(tsc --noEmit), eslint, prettier. Final run: 73 files / 745 tests green, typecheck clean,
lint 3 pre-existing max-lines warnings only.

| Item                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Status           | Commits   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | --------- |
| L00 incident guard: the MEASURED endpoint level step gates verification (pass within 2 LU, 2-3 LU review, >3 LU severe, both directions; missing measurement = unmeasured, review with a process-failure reason, never an automatic pass). Every ordinary handover measured (blending across the overlap, sequential across the cut). Legacy planned 5 LU gate kept as diagnostic. Measurement policy identity recorded independently from the renderer version. First-mix workflow names LOUDNESS_STEP_UNVERIFIED. buildLevelStepWav generated fixture carries an exact local step under benign whole-track summaries. Fake runner eburForInput receives the -ss seek so windowed master measurements script per side of a join. Acceptance: the -6.5 LU drop rejected despite planned exactly -5.0; +4.5 rise rejected; -2.5 review still blocks; manual-repair control (-0.3) passes; unknown does not pass; no threshold loosened                                                                                                                                                                                                                                                                                                                                                                                 | Delivered        | `ebf5c25` |
| L01 gain provenance: SetPlanEntry gains gainSource (pinned/derived), gainTrackId, gainPolicy (migration 029). Only deliberate pins (setGain) survive rebuilds verbatim, bound to track identity; derived gains re-derive every rebuild; absent = legacy (frozen for replay, re-derived on first edit, never an invented pin). buildEntries computes ONE resolved gain feeding entry, resolved-join contract, frozen request and manifest. replaceTrack drops the replaced track's gain (the incident: Feel Love Again inherited Delete's -0.1 dB; now derives -1.9 dB with the true-peak-headroom warning). Transactional setGain/clearGain (zod + MCP update_set_plan) with bounds validation, join-contract invalidation on gain edits, and PINNED_GAIN_PEAK_CONFLICT / PINNED_GAIN_STEP_* warnings for infeasible pins (reported, not clamped). clone --replan forwards pins only. Acceptance: replacement cannot retain -0.1; four representations agree; pinned-infeasible reports the conflict                                                                                                                                                                                                                                                                                                                  | Delivered        | `377c71b` |
| L02 loudness evidence guarantee: assessLoudnessEvidence (policy v1) - usable/missing/stale/invalid independent of DSP freshness; content-hash and meter-identity invalidation; an empty/failed series is never current evidence. windowShortTermLoudness coverage now measures the REQUESTED interval (60 s request over 1 s data reads ~1/60, not 100%), bounded by measured source duration; numeric meter floor (<= -70 LUFS) invalid; 3 s warm-up frames excluded (short-series exemption); frame indices map through firstFrameMs. track_loudness rows store first frame time, source duration, meter version (migration 030). One shared summarizer for the analysis pass and the new LoudnessBackfiller (loudness-only FFmpeg jobs - beat grids/keys untouched; per-track concurrent dedupe; cancellation; commit only against the re-verified measured hash; failures never overwrite stored rows). Service backfillLoudnessEvidence + MCP backfill_loudness_evidence + CLI analysis:loudness (resumable maintenance); the first-mix workflow backfills planned tracks before finalizing the plan, failures reported as LOUDNESS_EVIDENCE_MISSING warnings. Acceptance: DSP-current catalog with zero curves backfills once, reuses on repeat, re-measures on content/meter change, reports failures honestly | Delivered        | `bff2ade` |
| L03 resolved loudness profile (core): planning/loudness-profile.ts maps the placed plan geometry (same coordinates the renderer uses) to the five source regions - outgoing solo, outgoing overlap, incoming overlap, incoming solo, subsequent native body (8-bar aim, 4-bar minimum, rate-correct overlap mapping, body capped at the neighboring join, onset offsets are provenance). buildJoinLoudnessProfile summarizes stored series over exactly those intervals: predicted endpoint step with the L00 verdict, overlap excursions beyond the 3 LU envelope, compensated-intro body blast; missing evidence unknown (whole-track = ranking input only). profileIdentityKey invalidates on window/rate/overlap/track/gain/measurement changes. Service getSetPlanLoudnessProfiles: the incident's -6.5 LU local mismatch is visible BEFORE any full render. REMAINING: freeze profiles into resolved-join contracts/evidence and manifest join rows (consumed by L05's predicted-vs-measured comparison)                                                                                                                                                                                                                                                                                                        | Delivered (core) | `bbbc3d8` |
| L04 sequence gain solver (core): domain solveSequenceGains - per-entry intervals from -6/+3 dB, peak ceiling and pins; per-join constraint -budget - d_i <= g_(i+1) - g_i <= budget - d_i (2 LU budget, 1 LU aim); chain feasibility propagation; deterministic two-phase selection (aim then budget); rounding re-clamped under bounds; infeasibility reported as the exact blocking pin/peak/gain/local-window, never clamped. planning/gain-plan.ts derives d_i from the L03 profile regions; service.solvePlanSequenceGains applies solved chains as derived gains (one value everywhere) and leaves unsatisfiable plans untouched with the reason. Acceptance: the -11.2 LUFS boundary counterexample solved (incoming held at its -3.4 dB peak cap, outgoing comes down); A-B-C repairs move the whole component; gains never exceed bounds; pins honored and named when blocking; deterministic; unknown stays unknown. REMAINING: run inside candidate placement (windows.ts/timeline.ts feasibility) and reselect-on-infeasible, short-preview verification of proposals                                                                                                                                                                                                                                     | Delivered (core) | `b934ba6` |

Not started: L07's remaining scope - frozen-corpus tuning and matched-volume listening
evaluation (owner sessions on the owner's real material, including both incident masters and
the manual repair, which are now exposed tuning cases), and the release report. The automated
L07 portion is delivered: tools/scripts/loudness-regression-corpus.mts runs the investigation's
required synthetic defect classes through REAL ffmpeg and the production paths (scan, analysis,
render, checkRender, plan editing, backfill, solver) with a committed first-run report (10
cases: 9 TRUE-POSITIVE, 1 TRUE-NEGATIVE, 0 escapes, 0 false alarms, 95 s; the incident drop
reproduces at exactly -6.5 LU measured under a -4 LU planned step). Exit code gates on any
escape or false alarm. Re-run green after the L04 planner integration (101 s) and again
after the integration debt was cleared (96 s). Integration debt CLEARED by `932ba05`: L03
profiles freeze into resolved-join contracts (stamped after gains are final, measurement
identity included, absent without series), ride the manifest rows as predictedLoudness, and
checkRender reconciles predicted vs measured per join (predictedEndpointStepLu,
predictedMinusMeasuredLu - no live catalog lookups for old renders; the measured verdict
remains the only gate); the L06 repair now verifies solver proposals in short rendered
previews of the failing join before a full render is spent (severe preview = actionable
rejection, review/unmeasured preview proceeds, previewRenderId/previewVerdict persisted).

Remaining for the owner: L07's frozen-corpus tuning and matched-volume listening evaluation
on the real material (both incident masters and the manual repair are exposed tuning cases),
and the release report.

## Rollout evidence (19 October, owner session)

| Item                                                                                    | Result                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Library backfill (`analysis:loudness`)                                                  | 631/631 tracks measured, 0 failures, 0 reused — the incident catalog's zero-loudness-row state fully repaired                                                                                                                                                  |
| Incident re-proof (`tools/scripts/incident-reproof.mts`)                                | all three saved masters can no longer be called verified: the reported pair -6.5 LU (fail) and the opener +5.0 LU (fail) in every version; the manual repair's pair passes its endpoint (-0.2 LU) while its opener still fails — exactly the plan's acceptance |
| Real-catalog proof workflow (`tools/scripts/proof-workflow.mts`, 15 min liquid seed 41) | VERIFIED in 1.2 min, zero repairs, 4 tracks, worst handover step 1.10 LU (budget 2, aim 1); frozen-contract predicted-vs-measured deltas 0.1-1.1 LU                                                                                                            |
| Matched-volume listening kit (`tools/scripts/listening-kit.mts`)                        | 9 clips at -18 LUFS: the verified mix's three handovers plus the incident controls (-6.5 pair, +5 opener, review-band joins) — owner judgment pending                                                                                                          |
| Window remedy class shipped                                                             | gains -> window alternative (bounded, clamped to hostable overlaps, preview-gated, one per workflow) with both remedies named on terminal failure; track replacement stays manual by design                                                                    |
| Resolution identity                                                                     | JOIN_RESOLUTION_POLICY_VERSION bumped to 2 (predicted profiles + gain provenance in contracts)                                                                                                                                                                 |

| L05 output gating (core) | Delivered | `7967ec4` |

| L05 core detail: ONE continuous ebur128 pass over the master (render/loudness-check.ts) evaluated per join against the manifest's placed geometry - endpoint anchors (8-bar aim, 4-bar minimum, 90% coverage, 3 s trailing-window skip), bar-aggregated overlap trajectory (excursions beyond 3 LU outside the endpoint envelope lasting >= 1 bar), incoming native body check; verdicts keep the L00 budget with worst-of aggregation and per-join levelCheckDetail evidence. checkRender measures once, persists the verdict SEPARATELY from job completion keyed by render id + output checksum + policy (migration 031), reuses it for unchanged bytes, re-measures + warns on mutation (manifest checksum mismatch), and bumps the policy identity to output-curve-v1. Fake runner supports scripted per-frame curves and full-length curves for runner-written outputs. Acceptance: the reported master (-6.5) and opener (+4.5) still rejected with curve anchors reported; overlap hole/swell, body blast, sub-bar dips, trailing-window skip, neighbor cap and bar-length derivation pinned in pure tests; verdict reuse and mutation invalidation proven end-to-end. Publication fencing (staged, claim-guarded listen publication; job-id-named masters) already shipped with S5/T3/R12 and is relied on unchanged | Delivered (core) | `7967ec4` |

| L06 bounded repair: the first-mix workflow repairs loudness-verification failures with the L04 sequence solver (pins/peaks respected) - differing gains are applied as derived (L01) and re-rendered through the same verified path; budget 2 repair renders; identical-gain and unsatisfiable chains terminate actionably (exact blocking constraint); attempts persisted on the workflow row for idempotent resume and benchmark accounting; already-good output untouched. Acceptance: the workflow delivers only after full master+listen checks pass; the gain-repairable incident class needs no manual SQL or user track edits | Delivered | `685e51d` |

## Stage 0 stabilization & L00-L06 hardening (December 2026)

Closed the CI breaks and runtime/contract bugs found in the post-rollout review before starting Workstream 1. Verification: all 7 `tsc --noEmit` projects clean, `eslint .` 0 errors (4 pre-existing `max-lines` warnings; `timeline.ts` shrank 1,258 -> 1,206), `lint:exports` clean (408/408), `prettier --check .` clean, full `vitest run` **74 files / 777 tests passed**.

| Item                                                                                                | Status    | Summary                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tools & CI gate fixes                                                                               | Fixed     | Fixed TS2532 in `proof-workflow.mts`, ESLint template-expression errors in `proof-workflow.mts` and `listening-kit.mts`, Prettier formatting on 5 files; `listening-kit.mts` now deletes `.raw.flac` temps and uses blinded clip names/prompts                                                                                                                                                                                      |
| L04 solver math (`domain/src/loudness.ts`)                                                          | Fixed     | Fixed flipped `targetLo + EPS` sign bug, replaced capped iterative budget repair with exact `O(n)` forward projection over the arc-consistent feasible chain, enforced strict `<= budgetLu` after rounding, added optional `bodyDifferenceLu` constraint intersection (failing-first verified)                                                                                                                                      |
| L01/L03/L04 contract integrity (`gain-plan.ts`, `loudness-profile.ts`, `timeline.ts`, `service.ts`) | Fixed     | `applySequenceGainsToEntries` and `solvePlanSequenceGains({ apply: true })` now sync `resolvedJoin.gain` and recompute `resolvedJoin.loudness` via shared `buildResolvedJoinLoudness` instead of stripping `resolvedJoin` or leaving stale contract gains/predictions (failing-first verified)                                                                                                                                      |
| L05/L03 measurement geometry (`loudness-check.ts`, `coordinator.ts`, `loudness-profile.ts`)         | Fixed     | Enforced 1-bar floor on anchor sufficiency, capped `preWindow`/`postWindow`/`incomingSolo` against neighboring join overlaps, passed inferred output BPM into `outputBarMs` (failing-first verified)                                                                                                                                                                                                                                |
| L02/L05/L06 workflow hardening (`mix-workflow.ts`, `coordinator.ts`, `render-job-repository.ts`)    | Fixed     | Workflow re-solves gains and re-stamps contracts immediately after L02 backfill; deferred listen staging (`renders/{jobId}.listen.flac`) promotes to friendly plan-name path ONLY after `checkRender` passes; L06 rolls back rejected preview mutations, iterates all window candidates with readiness validation, skips loudness repair when non-loudness gates also failed, and avoids leaving error issues on repaired successes |
| P0.4 scalar summary & P0.6 Rubber Band PATH                                                         | Delivered | `getLoudnessSummary` avoids full JSON series parsing in `toTimeline`, rejects loudness rows whose `content_hash` disagrees with the DSP stage strong hash, caches series per planning run; `resolveRubberbandCli` discovers `rubberband`/`rubberband-r3` on `PATH` with platform-specific `RUBBERBAND_REQUIRED` hints                                                                                                               |
| Docs & plan reconciliation                                                                          | Delivered | Committed the 19 Oct investigation/review docs with updated status headers, aligned `README.md`, `apps/cli/src/usage.ts`, `docs/cli.md`, `docs/rendering.md`, `docs/tool-contracts.md`, `docs/beatmatching-followups.md`, and `docs/plans/implementation-plan-2026-10-18.md`                                                                                                                                                        |

## Workstream 1 — Benchmark & CI quality gate (W1.1–W1.7)

Delivered against `docs/plans/implementation-plan-2026-10-18.md` (Workstream 1).

| Item                                        | Status    | Summary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W1.1 CI-ready synthetic corpora             | Delivered | Added `tools/scripts/lib/isolated-config.mts` (never reads `dnb-crate.config.json`), migrated `audio-regression-corpus.mts`, `processed-deck-corpus.mts`, and `loudness-regression-corpus.mts`, added `audio-corpus` job in `.github/workflows/ci.yml`; verified `processed-deck-corpus.mts` exits 0 (3 TP, 3 TN, 0 escapes, 55 s)                                                                                                                                                                                                                                           |
| W1.6 Full-plan fingerprint                  | Delivered | Added `packages/catalog/src/planning/plan-fingerprint.ts` (`normalizePlanForComparison`, `planFingerprint`), exported from `@dnb-crate/catalog`, added unit tests (`plan-fingerprint.test.ts`), and upgraded determinism + replay + replay-of-replay tests in `planning.test.ts` (all 111 passing)                                                                                                                                                                                                                                                                           |
| W1.2–W1.5, W1.7 Benchmark harness & holdout | Delivered | Added `tools/scripts/benchmark/report.mts` (schema v1), `compare.mts`, `listening-sheet.mts`, `synthetic-crates.mts`, `freeze-holdout.mts`, `tools/benchmark/matrix.v1.json`, `tools/scripts/benchmark.mts` (warm + cold modes, exit codes 0/2/3/4, holdout milestone gate + exposure log), and `docs/benchmark.md`. Froze `holdout-v1` (631 tracks: 338 tuning / 293 holdout, 208/729 holdout artists, SHA `17275e5a...`). Live verified cold (`standard-demo`, 1/1 verified, 34 s) and warm tuning smoke (2/2 verified, 8 joins, 0 interventions, 0 invariant violations). |
| W1.8 Focused warm tuning baseline           | Delivered | Committed `tools/reports/benchmark/warm-tuning/20261209T062932Z-5546c63-warm-tuning.json` (13 diverse cells x seed 101, 65 joins, 30.7 min, 0 invariant violations): `verifiedMixRate` 15.4% (2/13), 23 intervention joins (35.4%), pool coverage 13.9% (47 tracks / 42 artists). Exact causes: 5 stored-grid residuals >40 ms (`140 ms`), 9 endpoint steps >2 LU (worst `-6.7 LU`, predicted within 0.0-0.2 LU but not gated during selection), 15 mid-overlap excursions (`-3.2` to `-9.1 LU`), 0 body blasts.                                                             |

## Workstream 2 — Better transitions before rendering (W2.0–W2.4)

Delivered against `docs/plans/implementation-plan-2026-10-18.md` (Workstream 2).

| Item                                                                      | Status    | Summary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W2.0 Layering & shared residual math                                      | Delivered | Moved alignment (`domain/src/alignment.ts`) and stored-grid residual math (`domain/src/residual.ts`) into `@dnb-crate/domain`, closing the `planning/windows.ts` -> `@dnb-crate/audio-renderer` layer exception and converting `recordingOf` in `planner.ts` to an `O(1)` map lookup                                                                                                                                                                                                                                                                    |
| W2.1 Pre-render predicted residual gate                                   | Delivered | Added `planning/predicted-residual.ts` (`predictJoinResidualMs`, `stampPredictedResiduals`), strict selection gate `PREDICTED_RESIDUAL`, strict quality gate `JOIN_PREDICTED_RESIDUAL`, and `render:check` `predictedResidualMs` + `predictorDisagreement` reporting                                                                                                                                                                                                                                                                                    |
| W2.3–W2.4 Bounded joint candidate join search & neighborhood revalidation | Delivered | Added `planning/window-candidates.ts` and `planning/join-candidates.ts` (`selectBestJoinCandidate`, `pairLoudnessFeasible`, `predictCombinedOverlapExcursionLu`, memoized per run, seeded near-best selection, bounded by `PLANNER_JOIN_MAX_CANDIDATES=16` / `PLANNER_JOIN_MAX_BAKES=12`), strict selection gates for `OVERLAP_EXCURSION` and `LOUDNESS_CHAIN_INFEASIBLE`, W2.4 neighborhood revalidation in `timeline.ts`, and `assertPlanReadyForRender` inside `mix-workflow.ts` `tryWindowRemedy`                                                   |
| W2.3–W2.4 tuning benchmark (`4157552` vs `5546c63` baseline)              | Evidence  | Same 13 cells x seed 101 (`tools/reports/benchmark/warm-tuning/20261209T072413Z-4157552-warm-tuning.json`, exit 0): `verifiedMixRate` **15.4% -> 46.2%** (+30.8 pp, 2/13 -> 6/13), `interventionRate` **35.4% -> 13.6%** (-21.8 pp, 23/65 -> 8/59), `worstAbsLevelStepLu` **6.7 -> 2.4 LU**, `res>40ms` **5 -> 0**, `probeFail` **5 -> 0**, `poolCoverage` 13.9% -> 12.4% (-1.5 pp), `p95` runtime 210 s -> 205 s, `0` invariant violations                                                                                                             |
| W2.2 Local timing confidence (DSP 3.14.0)                                 | Delivered | Added `audio-analysis/src/grid-phase-intervals.ts` (contiguous 8-bar kick+snare phase intervals: `agree` / `disagree` / `insufficient`), `planning/local-timing.ts` (`localTimingConfidence`, `pairLocalTimingConfidence`), `gridPhaseIntervals` schema + `SONIC_DESCRIPTOR_KEYS`, populated `resolvedJoin.alignment.confidence`/`coverage`, Decision D2 soft ranking signal in `join-candidates.ts`, and bumped `DSP_ANALYZER_VERSION` to `3.14.0` (owner schedules `analysis:run --scope stale --wait` to populate intervals across the live library) |

## Workstream 3 — Automatic repair & final mix report (W3.1–W3.4)

| Item                            | Status    | Summary                                                                                                                                                                                                                                                             |
| ------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W3.1 Repair policy & pin guards | Delivered | Added `packages/domain/src/repair-policy.ts` (`REPAIR_MAX_ALTERNATIVES_PER_JOIN = 3`, `REPAIR_MAX_FULL_RENDERS = 2`, `orderedRemediesFor`, `isJoinPinned`)                                                                                                          |
| W3.2 Join-scoped re-resolution  | Delivered | Added `packages/catalog/src/planning/join-repair.ts` (`proposeJoinRepair`: clones source plan with `repairedFromPlanId` lineage, honors pins, tries `next-candidate` -> `treatment-change` -> compatible `replace-track` with strict quality + residual validation) |
| W3.3 Workflow integration       | Delivered | Wired `STORED_GRID_RESIDUAL` bounded auto-repair (`repairs[]`, `REPAIR_BLOCKED_BY_PIN`, `REPAIR_EXHAUSTED`, `autoRepair: false` opt-out) into `MixWorkflowCoordinator` and MCP/domain workflow schemas                                                              |
| W3.4 Final mix report           | Delivered | Added `packages/catalog/src/render/mix-report.ts` (`buildFinalMixReport`, `formatFinalMixReportText`), attached `result.report` on workflows, and printed human tracklist/checks/limitations + exact resume command to stderr in `mix:create --wait`                |

## Workstream 4 — First use & scaled duration tolerances (W4.1–W4.6)

| Item                               | Status    | Summary                                                                                                                                                                                                                   |
| ---------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W4.1 `config:init`                 | Delivered | Added `apps/cli/src/commands/config-init.ts` (handled before `loadConfig()`): repeatable `--library`, validates existence and folder separation, refuses overwrite without `--force`, runs preflight, prints next command |
| W4.2 Preflight completeness        | Delivered | Added `NODE_VERSION_UNSUPPORTED`, `DATABASE_UNWRITABLE`, `OUTPUT_LOW_DISK` (`statfs`), and platform-specific FFmpeg/Rubber Band install hints in `packages/catalog/src/preflight.ts`                                      |
| W4.3 `setup:check` & Windows smoke | Delivered | Added `tools/scripts/setup-check.mts` (`pnpm setup:check` — runs without config; verified exit 0 locally), updated `README.md`, `docs/cli.md`, `docs/tool-contracts.md`, and `.github/workflows/windows-smoke.yml`        |
| W4.4 `mix:create` flags            | Delivered | Added `--mood`, `--energy` (`ENERGY_ARC_PRESETS`: `steady                                                                                                                                                                 | build | peak | wave`), `--no-auto-repair`, stderr stage progress, and `W3.4` summary output |
| W4.5 Scaled duration tolerances    | Delivered | Added `durationToleranceMs` (30 s / 45 s / 90 s) and `durationQualityWindowMs` (75 s / 150 s / 300 s) in `domain/src/constants.ts`, wired across `planner.ts`, `quality.ts`, and `validate.ts`                            |
| W4.6 `demo:create`                 | Delivered | Added `apps/cli/src/commands/demo.ts`: generates 8 synthetic 174 BPM tracks into `<outputRoot>/demo/crate` with isolated `<outputRoot>/demo/demo.sqlite` and manual keys, runs a 10-min strict workflow end-to-end        |

## L07 blind listening calibration — `output-curve-v2` (December 2026)

| Item                                                                                                         | Status           | Summary                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner 8-clip blinded matched-volume audition (`output/listening-blind-2026-12-09/verdicts.json`, `-18 LUFS`) | Verdict recorded | Perfect monotonic separation at 3.0 LU: all 6 clips from `0.2` to `3.0 LU` (`+0.2`, `-0.9`, `+1.1`, `+2.5`, `+2.8`, `+3.0`) judged **Good**; both incident controls (`+5.0 LU` opener rise, `-6.5 LU` Feel Love Again -> Love You So drop) judged **Bad**                                                                                                                                                                                                                        |
| Calibrated loudness budget (`output-curve-v2`)                                                               | Delivered        | Calibrated `LOUDNESS_STEP_VERIFY_BUDGET_LU` from `2` -> `3` LU and `LOUDNESS_STEP_SEVERE_LU` from `3` -> `4` LU across planning (`solveSequenceGains`, `pairLoudnessFeasible`) and post-render verification (`evaluateJoinLevelStepLu`), keeping `LOUDNESS_STEP_AIM_LU = 1` LU so ordinary pairs still tighten to `<= 1 LU` while dynamic/peaked pairs closing to `2.1–3.0 LU` are no longer needlessly rejected; bumped `LOUDNESS_MEASUREMENT_POLICY_ID` to `"output-curve-v2"` |

## Post-holdout fixes & milestone verification (December 2026)

| Item                                                                                    | Status    | Summary                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live library DSP `3.14.0` backfill                                                      | Complete  | Re-analyzed all `631 / 631` live tracks at `3.14.0` (`491` populated with 8-bar `gridPhaseIntervals`, `274` tracks with local `disagree` regions; `631 / 631` fresh `track_loudness` curves)                                                                                                                                                                                                         |
| First holdout milestone (`w2-w4-v2`, `0eb8a03`)                                         | Recorded  | `4 / 13` verified (`30.8%`), `9 / 58` interventions (`15.5%`), `0` timing/probe failures; exposed two concrete structural bugs: L06/W3 repair stripping `resolvedJoin` and accepting `review`/`unmeasured` previews, plus optimistic `wOut + wIn = 1.27` mid-overlap excursion prediction                                                                                                            |
| 2-band unity-sum overlap model & verified repair (`bf42e12`)                            | Delivered | Replaced `predictCombinedOverlapExcursionLu` with exact unity-sum 2-band bass handover (`effectiveLowHandoverFrac` matching `mix-presets.ts` including `landing` drops), added post-solve chain excursion check in `selection.ts`, plumbed `excludeCandidateKeysByPair` into `buildEntries`, added `preScreenPlanJoinLoudness`, and strictly gated preview repair acceptance on `verdict === "pass"` |
| Warm-tuning verification (`bf42e12`, 13 cells × seed 101)                               | Verified  | `9 / 13` verified (`69.2%`, up from `15.4%` baseline), `2 / 68` interventions (`2.9%`, down from `35.4%`), worst `                                                                                                                                                                                                                                                                                   | step | = 2.5 LU`(down from`6.7 LU`), `0`fails,`0`probe fails,`0`residuals > 40 ms,`0` invariant violations |
| Follow-up holdout milestone (`w2-w4-v2-fix`, `8a5fb56`, 293 unseen artists × seed 9001) | Verified  | **`10 / 13` verified (`76.9%`)**, **`10 / 10` rendered mixes verified (`0` check-failed, `0` render-failed)**, **`7 / 7` (100%) full-library mixes verified**, **`0 / 65` interventions (`0.0%`)**, **`65 / 65` level pass**, worst `                                                                                                                                                                | step | = 2.2 LU`, `0`probe fails,`0`residuals > 40 ms,`0`invariant violations,`p95 = 159 s`                |
