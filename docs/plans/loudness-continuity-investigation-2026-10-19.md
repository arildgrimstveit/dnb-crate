# Loudness continuity: incident investigation and implementation handoff

19 October 2026. Investigated against `c1a13bd`; production audio code is unchanged from
`ad37ac2`. This document is the source for the addendum to **DnB Crate: review and next steps**.
It supersedes the loudness portions of P0.1-P0.5 and W5.1-W5.3 where they conflict. Vocal work
remains separate. Status: **L00–L06 and the automated L07 corpus are implemented on `main`; owner listening evaluation and release report remain open**.

## 1. Priority and verified result

**Default mixes must not deliver large unintended loudness drops or rises.** Make loudness
continuity a condition of a verified mix, alongside timing and peak safety. Tightening the
whole-track LUFS threshold alone cannot establish this condition.

The reported Feel Love Again -> Love You So handover really falls **6.5 LU** in the saved
master. Fresh FFmpeg measurements reproduce the old check's result: -14.3 LUFS over the
10 seconds before the blend, versus -20.8 LUFS over the 10 seconds after it. The blend lasts
44.138 seconds. The drop persists after the blend, rather than being only a quiet intro.

Three saved versions were measured, each with **27 tracks and 26 joins**. Previous chat
messages calling these 27 joins were incorrect. Their SHA-256 hashes match their manifests.
These are three related versions of one set, not 78 independent musical test cases.

- Original with Delete (`c486cdce...`): Delete -> Love You So measures **-5.0 LU**;
  its planned whole-track step is -4.7 LU. Seven joins exceed 2 LU; two exceed 3 LU.
- Reported failure with Feel Love Again (`a2731397...`): the pair measures **-6.5 LU**;
  its planned step is exactly -5.0 LU. Six joins exceed 2 LU; two exceed 3 LU.
- Manual adjustment plus Generator (`8ba2e6b9...`): the pair measures **-0.3 LU**;
  its planned step is +1.2 LU. Four joins still exceed 2 LU; one exceeds 3 LU.

All three have zero failures under the current planned-level gate. Amnesia -> Heartbeat Loud
measures **+4.5 LU in all three**, demonstrating that the same weakness allows upward jumps.
The last version still has -2.5, +2.3 and +2.7 LU changes elsewhere. Those are screening results,
not independent listening verdicts or calibrated proof that every one is objectionable.

The investigation reads the catalog in SQLite read-only mode, snapshots immutable render
requests/manifests, measures five source files and all three masters, and reruns the two
10-second measurements for every join. No tracks, plans, source audio or existing renders
were changed. Raw logs, full curves, checksums and scripts are preserved locally.

<!-- PDF pagebreak -->

## 2. What produced the drop

The stored and freshly measured source summaries agree: Feel Love Again is **-6.0 LUFS,
+1.9 dBTP**; Love You So is **-7.8 LUFS, +3.3 dBTP**. Positive decoded true peaks are the
meter's observations, not evidence here of a unit/sign parsing bug. Both files are Ogg.

The actual render gains were **-0.1 dB** and **-3.3 dB**. Their whole-track arithmetic is:
`(-7.8 - 3.3) - (-6.0 - 0.1) = -5.0 LU`. The current gate rejects only `abs(step) > 5`.
Exactly 5.0 passes, and rounding hides distinctions smaller than the displayed precision.

Actual local material is less balanced than the whole-track summaries. Continuous source
curves give a pre-join median of about -4.7 LUFS for Feel Love Again and a post-join median
of about -8.0 LUFS for Love You So. Thus **3.3 LU of local source difference + 3.2 dB of
gain difference = 6.5 LU**. The final common -9.5 dB master gain shifts both equally; it
cannot create or repair that relative difference. The manifest records no limiter.

<!-- PDF incident-chart -->

**Correction to the earlier explanation.** The existing `levelStepLu` is two integrated
10-second measurements outside the overlap. It does not measure the overlap's median.
Love You So's raw overlap and its first stable post-overlap region both have approximately
-8.0 LUFS short-term medians. Calling the extra 1.5 LU solely a quiet pre-drop intro was
unsupported. Feel Love Again's unusually loud local outgoing material explains much of it.

The manual gains changed from (-0.1, -3.3) to (-4.5, -1.5), improving the relative balance
by **6.2 dB**, consistent with the measured change from -6.5 to -0.3 LU. The master gain
also changed from -9.5 to -9.1 dB: unchanged passages became about 0.4 dB louder, contrary
to the earlier statement that the mix-wide gain stayed the same. Generator also changed,
so this is an observational before/after comparison, not a controlled whole-mix A/B.

<!-- PDF pagebreak -->

## 3. Root causes and limits of the manual repair

**A. Replacement gains are stale.** `service/plan-editor.ts` copies `gainDb` from the
replaced entry; `planning/timeline.ts` preserves any prior numeric gain as pinned.
Feel Love Again inherited Delete's -0.1 dB despite having a +1.9 dBTP source peak.
A fresh call to `levelMatchGainDb` would return -1.9 dB with `true-peak-headroom`.
That 1.8 dB correction alone would leave about a **4.7 LU** measured drop. The issue
already existed with Delete, so replacement amplified an existing policy weakness.

**B. Independent peak caps defeat matching.** The planner chooses one set median, then
clamps every track independently within -6/+3 dB and the per-source peak cap. When a
quiet track cannot reach the reference, the louder neighbor does not come down to meet it.
The original set's manifest-derived integrated median is -5.3 LUFS. A direct fresh
calculation for Love You So asks for +2.5 dB but is capped at -3.3 dB. The earlier +1.7 dB
claim was not supported by the saved set. The cap result is the same either way.

**C. The newer measurement policy had no data.** `track_loudness` contains **0 rows for
642 catalog tracks**. Both incident files retain DSP 3.13.0 evidence from 10 October.
The migration creates storage but does not backfill it; `dspFreshness` does not require a
usable loudness row. A current DSP row can therefore bypass the analysis that would populate
the series. Every track in these renders necessarily used integrated fallback. Wiring a
series median into the planner did not make these mixes section-aware.

**D. Verification accepts the wrong evidence.** `render/coordinator.ts` gates
`plannedLevelStepLu` from whole-track summaries. The measured -6.5 LU is advisory;
missing level evidence also does not fail that gate. No local loudness feasibility requirement
stops planning. Final common gain controls absolute output peaks, not relative handover levels.

**E. Existing helpers need repair before adoption.** `solveSetGains` only tries original
body values as common references. On this pair it returns -2.0/-3.4 dB and leaves 3.2 LU
of integrated mismatch. It misses a feasible reference of -11.2 LUFS with -5.2/-3.4 dB
gains, because -11.2 is a headroom boundary, not an original body value. This is a pure-helper
reproduction, not a prediction that integrated matching would solve the audible window.

**F. The manual fix is evidence, not a safe implementation template.** Raw SQL changed
three gains without rebuilding their resolved-join contracts. Those three contracts still
contain the old gains; rendering uses the entry gains. Love You So at -1.5 dB exceeds the
current per-source cap, although the actual final master still measures -1.0 dBTP. Its
neighbors now measure -1.9, -1.5 and +1.1 LU, but other joins remain outside 2 LU.
Use transactional plan edits, shared headroom rules and a full-sequence recheck.

<!-- PDF pagebreak -->

## 4. Proposed acceptance policy

**Initial product target: aim within 1 LU; require at most 2 LU for automatic verification
of an ordinary handover, in either direction.** Above 2 LU triggers repair/review; above
3 LU is a severe failure. These are proposed conservative starting values to validate with
matched-volume listening, not established perceptual laws. Do not silently enlarge the
budget because a library or gain bound makes it difficult to meet.

Measure three things separately. First, the outgoing solo passage immediately before the
overlap and the incoming solo passage after the outgoing deck has gone. Second, the mixed
overlap for sustained valleys and swells. Third, the incoming native body, so compensating
a quiet intro cannot create a later blast. Raw decks are useful for prediction; the processed
mixed output is authoritative for verification.

- Use beat/phrase-aware anchors: aim for 8 bars of clean outgoing and incoming material;
  require at least 4 usable bars and 90% valid measurement coverage. Do not cross neighboring
  joins. Trim around actual rendered placement, rate regions, alignment offsets and treatments.
- Use the median of continuous 3-second short-term loudness for sustained level. Account
  for the trailing meter window: the first three seconds after a handover include its history.
  Preserve the old 10-second integrated measurements as diagnostic fields, not the new policy.
- During overlap, screen bar-aggregated momentary loudness for excursions more than 3 LU
  outside the endpoint envelope lasting at least one full bar. Also record maximum excursion,
  duration and short-term trajectory. Calibrate this rule on known-good dynamics before release.
- A quiet incoming intro may play underneath a strong outgoing deck. Do not force their
  raw overlap LUFS to match. Judge the combined blend and the point where the new deck takes over.
- Missing, stale, truncated, silent or insufficient material means **unmeasured/review**,
  never zero difference or an automatic pass. Obtain fresh data or try another candidate.
- Preserve deliberate musical dynamics. A mood or rising-energy brief is not permission for
  an arbitrary volume jump. Any explicit dynamics exception must name the interval and intended
  envelope, stay visible in the report, and be verified against that envelope.

Keep final output true peak at **-1 dBTP**, with the existing measured encoding tolerance.
Start with conservative shared per-deck headroom. Do not copy the manual cap bypass.
A future float-bus-aware model can use verified shared headroom, but must prove every
intermediate stays float, every encoded output meets the ceiling, and neither limiting nor
global attenuation causes unreported artifacts or loss of achievable output loudness.

Never silently compress or normalize every moment to a constant level. Prefer static deck
gains and better entry/exit windows. If both incoming and outgoing constraints cannot be met
for a middle track, reselect the transition before adding bounded gain automation as later work.

<!-- PDF pagebreak -->

## 5. Implementation tasks: evidence, edits and measurement

**L00 - Freeze the incident and add a delivery guard (S).** Preserve immutable render IDs,
audio hashes, frozen requests, raw meter logs and the numerical reproduction. Add a generated
fixture with passing integrated summaries but a 6.5 LU local step, plus a +4.5 LU rise.
In strict workflows, observed measured discontinuities outside the proposed 2 LU budget must
not be called verified. Missing measurements must be review, with process failure reasons.
Use the existing endpoint check as temporary containment; L05 replaces it with the complete
metric. Record measurement policy/version independently from renderer version.

Touch `render/check-metrics.ts`, `render/coordinator.ts`, `domain/constants.ts`,
`mix-workflow.ts` and catalog/render tests. **Acceptance:** both incident failures are
rejected despite passing the old planned gate; correct controls pass; unknown does not pass.
No threshold is loosened to make a fixture green. L00 can ship ahead of the solver.

**L01 - Make gains valid across every edit (M; absorbs P0.1/P0.2).** Add explicit gain
provenance, policy version and binding to track identity; distinguish derived from deliberate
user pins. Clear the replaced track's derived gain, recompute affected constraints, and preserve
unrelated explicit pins. Use one resolved value in entry, contract, frozen request and manifest.
Add transactional `setGain`/`clearGain` APIs and validate gain bounds, peak feasibility and
neighbor changes. Include clone/replan, trims, rate changes and no-op edits, not only replacement.

Touch `domain/planning.ts`, `domain/contracts/planning.ts`, `contracts/resolved-join.ts`,
`catalog/service/plan-editor.ts`, `planning/timeline.ts`, `set-plan-repository.ts`, migration
registration, CLI/MCP contracts and tests. Use the next available additive migration number.
Preserve historical render snapshots; legacy plans without provenance stay frozen for replay
and are explicitly migrated/rederived on edit, without inventing historical user pins.
**Acceptance:** Delete -> Feel Love Again cannot retain -0.1 dB as an automatic gain; all
four representations agree; a pinned infeasible plan reports the actual conflict.

**L02 - Guarantee usable loudness evidence (M; extends P0.4).** Add a versioned loudness
completeness/freshness check independent of DSP-current status. Backfill missing/stale series
for selected tracks before finalizing a plan; support a resumable library-wide maintenance run.
Prefer a loudness-only FFmpeg job, preserving beat grids/keys. Deduplicate concurrent work,
honor cancellation/claim ownership and commit only against the measured source hash.

Touch `analysis/coordinator.ts`, a new `analysis/loudness.ts`, `analysis-repository.ts`,
`mix-workflow.ts`, analysis contracts and migrations. Store first frame time, cadence, source
duration, meter identity/version, coverage and content hash. Require finite measurements and
successful FFmpeg exit; an empty failed measurement cannot become current evidence. Fix numeric
meter floor/warm-up handling and coverage against the requested interval, not just array overlap.
`windowShortTermLoudness` currently reports 100% for a 60-second request backed by one second
of data. **Acceptance:** a DSP-current catalog with zero curves backfills once, reuses on
repeat, invalidates on content/meter changes and reports failed/partial coverage honestly.

<!-- PDF pagebreak -->

## 6. Implementation tasks: exact windows and joint gains

**L03 - Build one resolved loudness profile (M; replaces W5.1).** Add
`planning/loudness-profile.ts`. Resolve source-to-output mappings from the shared join/rate
geometry, then summarize outgoing solo, outgoing overlap, incoming overlap, incoming solo and
the subsequent native body. Store bounds, statistics, valid/time coverage, source hashes and
measurement identity. Cache source curves per planning run; invalidate profiles on window,
rate, treatment, track or gain-policy changes. Whole-track summaries remain ranking fallback;
they cannot prove local acceptance.

Freeze profiles in `evidence.ts`, resolved-join contracts and manifest join rows. Avoid fetching
live catalog measurements when checking an old render. Extract touched builders from the large
coordinator/timeline modules. **Tests:** quiet intro/hot body, hot outgoing tail, no clean solo
body, short/truncated source, 1.01x overlap with native-rate body, nonzero onset offset and edit
invalidation. **Acceptance:** planner and renderer refer to the same actual intervals; the
incident exposes its local mismatch before a full render.

**L04 - Solve gains for the connected sequence (L; replaces W5.3).** For each entry choose
a single static gain within -6/+3 dB, tightened by the shared per-deck peak ceiling and any
explicit pin. For each ordinary join constrain the difference between local outgoing and
incoming reference levels plus gains to at most 2 LU; aim at 1 LU. Check body levels too.
A middle entry's gain participates in both neighboring joins. Optimize deterministically:
satisfy hard constraints, minimize peak/headroom risk and boost, then prefer small changes
from the initial body match. Do not use a body-versus-integrated outlier trigger: the incident
is about local sections, peak constraints and edit provenance, not that particular discrepancy.

Extend `domain/loudness.ts` with a sequence constraint solver and place orchestration in
`planning/gain-plan.ts`. Feasible level intervals are `[L_i + minGain_i, L_i + maxGain_i]`;
include constraint intersections/boundaries, not only original loudness values. Model adjacent
differences directly rather than forcing every body in an hour to one common reference.
Reject empty gain intervals explicitly; rounding must not move a safe solution over a peak cap.

For implementation, if a join's ungained local difference is `d_i`, encode
`-2 - d_i <= g_(i+1) - g_i <= 2 - d_i`. Intersect each gain's allowed interval with pins
and headroom, propagate feasibility along the chain, then select a deterministic feasible
solution under the stated objective. Multiple body/window constraints on the same pair must
all hold. This makes an infeasible interval an explainable result rather than a clamped guess.

Run after candidate placement and after plan edits, then revalidate the entire affected connected
component, potentially the whole set. Gains inform candidate feasibility in `windows.ts`,
`timeline.ts` and the planned joint candidate search. If unsatisfiable, return the exact blocking
pin, peak bound, gain bound or local window. Try existing 8/16/32-bar alternatives and compatible
windows before replacing a track. Report diversity and duration costs.

**Tests:** the -11.2 LUFS feasible-reference counterexample; high-crest-factor incoming;
both directions; A-B-C repair that would break A-B; two loud bodies with a quiet blend; gains
at bounds; source peak demanding more attenuation than -6; pins; deterministic tie handling;
unknown measurements; clone/replan and resume. **Acceptance:** no silently clipped infeasible
solution, no stale derived gain, and all affected joins meet their predicted budgets or the
plan stops/reselects with a structured reason. Verify the proposal in short rendered previews;
source-only LUFS arithmetic cannot model all EQ, crossfade summation or time-stretch effects.

<!-- PDF pagebreak -->

## 7. Implementation tasks: rendered checks and automatic repair

**L05 - Gate the actual output and publish only verified copies (L; replaces P0.3/W5.2).**
Use one continuous FFmpeg loudness pass on the master, preferably shared with final mastering
measurement. Keep true frame times, avoid truncated stderr and meter resets per window, and
associate the curve with the output checksum. Evaluate the profile's pre/post anchors,
overlap trajectory and incoming body. Return pass/review/fail plus signed step, excursion
duration, coverage and reasons. Strict default delivery requires pass for every ordinary join.

Extract `render/loudness-check.ts` and a shared domain verdict function; wire
`audio-renderer/mix.ts`, `parse.ts`, `render/check-metrics.ts`, coordinator, render contracts,
CLI/MCP schemas and workflow. Preserve `plannedLevelStepLu` as a legacy diagnostic; compare
predicted and measured profiles explicitly. Recheck the actual listen encoding as well as the
master, with a declared codec tolerance. Match manifests to file hashes before trusting evidence.

Persist verification separately from render-worker completion, keyed by render ID, output
checksum and measurement-policy version. A changed file or policy invalidates the cached verdict;
it must not reuse a prior successful check solely because the render job is marked succeeded.

The renderer currently publishes the friendly listen path before the workflow's later check.
Stage new candidates by job ID, verify, then atomically promote the friendly path. A failed
candidate must not replace an older verified file. Separate rendered from verified status;
`render:start --wait`, CLI and MCP should not imply musical verification merely from job success.
Recheck legacy renders with a current measurement policy without rewriting their frozen inputs.

**Tests:** equal integrated values with a loud local tail; passing endpoints with a deep
mid-overlap hole or swell; both failure directions; missing/nonfinite measurements; known
intentional breakdown; short body; output mutation; listen/master discrepancy; crash during
verification and publication fencing. **Acceptance:** the reported master is rejected for -6.5 LU
and its opener for +4.5 LU; the adjusted pair passes the endpoint test while its overlap/body
still receive their own checks. The manually adjusted hour is not certified by that one passing
pair; unverified bytes cannot become the friendly listen result.

**L06 - Bounded loudness repair in the normal workflow (M).** Add a loudness diagnosis to
the planned repair system. Try a joint gain adjustment and cached short preview, then window/
length/treatment alternatives, then a compatible replacement. Respect required tracks, pins,
artist spacing, duration, mood and full-sequence level constraints. Never retry identical
content hashes or silently widen limits. Default budget: three alternatives per failing join
and two extra full renders per request; budget exhaustion returns an actionable failure.

Persist the source plan revision, measurement policy, failing windows, proposed gains, all
affected joins, preview/full render IDs and outcome. Resume idempotently. Keep failed evidence
for benchmark accounting. **Tests:** gain-repairable incident, window-repairable quiet intro,
infeasible pinned pair, cancellation/resume, and unchanged already-good output. **Acceptance:**
the workflow delivers only after the full master and listen checks pass; no manual SQL or
repeated user-driven track edits are required to fix a supported loudness failure.

<!-- PDF pagebreak -->

## 8. Regression suite, evaluation and release

**L07 - Prove the prevention, not just the numerical improvement (M).** Commit synthetic
audio and numerical fixtures; keep copyrighted source audio and detailed catalog snapshots
local. Add cases to `audio-regression-corpus.mts`, `processed-deck-corpus.mts` and the planned
benchmark runner. Verify the same production code path used by ordinary create/edit/render
requests, not a special test-only checker. Persist expected defects and observed outcomes.

Required regressions: (1) inherited replacement gain; (2) a peak-limited quiet track next to
a hot one; (3) identical integrated LUFS with unequal local passages; (4) a 3.2 dB gain step
on a 3.3 LU source difference; (5) upward jumps; (6) equal endpoint levels with a blend hole;
(7) a compensated intro followed by a too-loud body; (8) edits moving the defect to a neighbor;
(9) absent/stale/truncated/floor-valued series; (10) solver boundary feasibility; (11) inconsistent
entry/contract/manifest gains; (12) codec/float-intermediate/peak safety and publication races.

Use real private references as development examples, including both bad masters and the manual
repair. They are now exposed tuning cases, not holdouts. Freeze unseen recordings/artists before
choosing final thresholds. Test several durations, moods, seeds, library sizes, mastering styles
and crest factors. Include intentional breaks, sparse intros and abrupt authored drops to measure
false positives. Obtain matched-volume listening judgments on the full handover and the following
body, not only a short overlap. No new listening verdict is claimed by this investigation.

**Release conditions:** every required synthetic defect fails; known-good controls remain
acceptable; the reported incident and opener cannot escape; all ordinary joins in newly verified
mixes have valid local evidence and meet the declared budgets; final true peak remains compliant.
Impossible requests fail clearly. The same frozen inputs reproduce gains, windows and verdicts.
Unmeasured cases and all rejected attempts remain in the denominator.

Report verified mixes/request, human intervention rate, signed step distributions and worst
absolute step, sustained blend excursions, unknown coverage, preview/full-render counts,
runtime, disk usage, track/artist diversity and duration error. A lower defect count achieved
by refusing most of the library is not sufficient. Follow the existing roadmap's target of
at least 100 tuning and 100 held-out joins where supply permits; smaller trials are pilots.

Run targeted tests while developing, then the existing typecheck, lint, export, formatting,
full test suite and synthetic corpus CI. Record exact commands and results in the ledger.
Version schemas additively; bump measurement-policy identity for verdict changes,
join-resolution identity for planning changes, and renderer identity for changed audio or
manifest behavior. A fresh measurement must not silently rewrite a historical benchmark.

**Dependency order:** L00 first; L01 and L02 can proceed independently. L03 needs L02;
L04 needs L01/L03; L05 uses L03 and can develop alongside L04; L06 needs L04/L05.
L07 fixtures begin with L00 and expand with every task. Freeze evidence before policy changes,
but do not delay the incident guard until the entire broad benchmark project is complete.

<!-- PDF pagebreak -->

## 9. Handoff, evidence and unresolved choices

Start with the incident reproductions and the currently passing output that the owner rejected.
Implement L00 and gain provenance, then reliable measurement and the sequence solver.
Do not start by changing one threshold, enabling the existing solver unchanged, or assuming
`analysis:run` will backfill loudness for DSP-current tracks. The old W5.2 report-only policy
and W5.3 opt-in outlier solver are superseded by this plan.

**Primary implementation locations.** Gain construction and caps:
`packages/catalog/src/planning/timeline.ts` (`levelMatchGainDb`, `buildEntries`). Edit
invalidation: `packages/catalog/src/service/plan-editor.ts`. Measurement read/solve:
`packages/domain/src/loudness.ts`. Parsing and output processing:
`packages/audio-renderer/src/parse.ts` and `mix.ts`. Measurement storage/freshness:
`packages/catalog/src/analysis-repository.ts`, `analysis/coordinator.ts`,
`analysis/dsp-identity.ts`, migration 028. Verification:
`packages/catalog/src/render/check-metrics.ts` (`measureLevelStepLu`) and
`render/coordinator.ts` (`levelFail`, manifest rows, listen publication).

**Existing tests to extend.** `packages/catalog/test/planning.test.ts`,
`render.test.ts`, `analysis.test.ts`, `mix-workflow.test.ts`;
`packages/domain/test/loudness.test.ts`; `packages/audio-renderer/test/loudness.test.ts`
and `packages/audio-renderer/test/graph.test.ts` for parsing. Add separate profile/constraint
tests instead of growing already-large coordinator tests unnecessarily.

**Local evidence package:** `output/loudness-investigation-2026-10-19/` contains
`investigate.py`, `summary.json`, `counterfactuals.mts`, `counterfactuals.json`, full raw
FFmpeg logs, continuous curves, all per-join endpoint measurements and three frozen snapshots.
`investigate.py` uses read-only SQLite and caches measurements locally; delete only the relevant
measurement cache if deliberately repeating a scan with changed tools. It is an incident tool,
not the eventual production checker. Its continuous-curve screening uses 10-second medians;
the proposed beat-aware production metric still requires implementation and calibration.

**Full render identities:** original `c486cdce-9f51-4324-baaf-318cdcdeccde`;
reported failure `a2731397-dacb-45cf-bb89-bd7df7518f4d`;
manual adjustment `8ba2e6b9-e67c-4d05-9b12-75a2ff1f4172`.
Each master is `output/renders/<render-id>.flac`. The shared plan ID is
`e5418c4c-cc86-46a6-a610-cabda1884a1b`, but that plan has been edited; use each job's
frozen snapshot for reproduction. The friendly filename points to the latest version.

**Unresolved choices with working defaults.** Validate the 1 LU aim / 2 LU automatic
budget and overlap excursion rule on the frozen corpus. Keep conservative shared per-deck
headroom initially; investigate float-bus-aware relaxation separately. Keep static gains
first; require evidence before introducing time-varying gain or compression. A final master
can meet its peak ceiling while missing the requested integrated loudness; report that
tradeoff honestly, as these masters finish around -16 LUFS against a -14 LUFS target.

This investigation establishes a reproducible failure chain and a plan to prevent it.
It does not certify the current hour, every possible musical transition, or a not-yet-built
2 LU policy. Completion requires the production changes, regression evidence and listening
acceptance described above.
