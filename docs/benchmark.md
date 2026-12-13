# Quality benchmark & holdout rules

Generated runs go to `output/reports/` (gitignored). CI uploads its own corpus results as artifacts. Keep only reusable references in `tools/reports/`: the listening calibration, frozen timing failures and one matching tuning baseline. Replace the baseline deliberately, after comparing identical requests. Earlier committed runs remain in Git history at `123d142`.

This repository evaluates mix-planning and rendering changes on three separate evidence channels:

1. **Synthetic technical corpora (mandatory CI gate):**
   - `tools/scripts/audio-regression-corpus.mts` (source-deck timing probe)
   - `tools/scripts/processed-deck-corpus.mts` (rendered-master processed timing)
   - `tools/scripts/loudness-regression-corpus.mts` (end-to-end L00–L06 loudness continuity)
   - All three use `tools/scripts/lib/isolated-config.mts` (no local config file needed) and run in the GitHub Actions `audio-corpus` job.

2. **Real-library warm & cold benchmark (`tools/scripts/benchmark.mts`):**
   - Request matrix: `tools/benchmark/matrix.v1.json` (moods, energy arcs, 15/30/60 min durations, 25/60/150/full pool sizes, and difficulty pools, with disjoint `tuning` seeds from 101 and `holdout` seeds from 9001).
   - Versioned report schema (`schemaVersion: 1`): `tools/scripts/benchmark/report.mts`. Reports write to `output/reports/benchmark/<suite>/<runId>.json` and never overwrite earlier runs.
   - Comparator: `tsx tools/scripts/benchmark/compare.mts <baseline.json> <candidate.json>`.
   - Determinism & contract invariants checked per run: full-plan fingerprint (`planFingerprint` in `packages/catalog/src/planning/plan-fingerprint.ts`), `resolvedJoin.gain.gainDb === entry.gainDb`, and every unmeasured probe join carrying an explicit reason.

3. **Matched-volume listening evidence:**
   - [Beatmatching calibration](../tools/reports/beatmatching-calibration.md) records owner A/B verdicts, timing counterexamples and the source-probe exceptions.
   - Listening verdicts remain separate from technical passes. Use `tools/scripts/benchmark/listening-sheet.mts <report.json>` and `tools/scripts/listening-kit.mts` (blinded clips matched to `-18 LUFS`). Pending verdicts are always reported as pending, never as passes.

## Holdout freeze rules (W1.4, Decision D3)

- Freeze once before tuning: `tsx tools/scripts/benchmark/freeze-holdout.mts` (default seed `20261018`, fraction `0.30`).
- Partitioning is **artist- and recording-family-disjoint**: ~30% of canonical artists (and every recording family containing any holdout artist) go to `holdout`. Holdout artists never appear in `tuning` runs.
- The manifest is library-specific and gitignored at `data/benchmark/holdout-v1.json`. Refuses to overwrite without `--force`.
- Running `--split holdout` requires `--milestone <name>` and appends every exposure to `data/benchmark/holdout-log.json`. Holdout results are reported at milestones only and are never used to tune thresholds.

### Current frozen split (`holdout-v1`, local catalog)

- Frozen at: `2026-12-09` (git `460013c`, seed `20261018`, fraction `0.30`)
- Manifest SHA-256: `17275e5a21e3842f5da4efd2bb597c94b542112e286fccc41da6a515401c7a67`
- Counts: `631` total tracks (`338` tuning / `293` holdout), `729` canonical artists (`208` holdout), `627` recording families (`290` holdout)
- Initial baseline evidence (`W1.8`):
  - Cold synthetic demo (`standard-demo`, 6 min): `1/1` verified in `34 s`, `0` interventions, `0.00 LU` step, `0` invariant violations.
  - Focused 13-cell warm tuning baseline (commit `5546c63`, seed `101` spanning all 5 moods, 4 arcs, 15/30 min durations, 25/60/full pools, and all 4 hard strata):
    - **`verifiedMixRate`: `15.4%` (`2/13` verified, `10` check-failed, `1` plan-blocked on `hard-low-stability-15`, `0` infra/render errors)**
    - **Joins:** `65` total, **`23` interventions (`35.4%`)**, `0` invariant violations, `planFingerprint` reproduced.
    - **Failure breakdown across the 23 intervention joins:** `5` stored-grid residuals `> 40 ms` (`140 ms`, all `Girl In The Fire -> Rendezvous`), `9` measured endpoint steps `> 2 LU` (`5` severe `> 3 LU`, worst `-6.7 LU`, predicted within `0.0–0.2 LU` — shipped because selection did not gate loudness feasibility), `15` mid-overlap excursions (`-3.2` to `-9.1 LU`), `0` body blasts.
    - **Diversity & runtime:** `47` distinct tracks / `42` distinct artists (`13.9%` tuning pool coverage), p95 request runtime `210 s`, total `30.7 min`.
  - **After joint candidate search (`4157552`, same 13 cells × seed `101`):**
    - **`verifiedMixRate`: `15.4% → 46.2%` (`+30.8 pp`, `2/13 → 6/13`)**
    - **`interventionRate`: `35.4% → 13.6%` (`-21.8 pp`, `23/65 → 8/59`)**
    - **`worstAbsLevelStepLu`: `6.7 LU → 2.4 LU` (`-4.30 LU`; zero severe `> 3 LU` handover steps)**
    - **`storedGridResidualMs > 40 ms`: `5 → 0`**; **`probeFailJoins`: `5 → 0`** (`probePass`: `30 → 35`)
    - **`poolCoverage`: `13.9% → 12.4%` (`-1.5 pp`, within `<= 5 pp` budget)**; **`p95RequestRuntimeMs`: `210 s → 205 s` (`-4.8 s`)**; **`invariantViolations`: `0`**

## December 9 reference runs

- [Warm tuning, `bf42e12`](../tools/reports/warm-tuning-baseline.json): 9/13 verified, two plan blocks, two check failures. 2/68 joins required intervention. Both were overlap excursions (+3.5 and −5.4 LU); their endpoint steps were +1.0 and +1.3 LU. The run used 48/338 tracks and 40 artists; 10 distinct pairs recurred. Worst absolute endpoint step 2.5 LU.
- Holdout milestone `w2-w4-v2-fix` (`8a5fb56`): 10/13 verified, three plan blocks. All 65 rendered joins passed the level check, zero interventions, 45/293 tracks used. This was a second exposure of the same partition, not a fresh library.
- Both are focused, single-seed **pilots**. The original goal was ≥100 joins per split. The original baseline used stricter endpoint thresholds, so the improvement cannot be attributed to the planner alone. The headline rate includes blocked requests; join rates do not. Neither statistic measures owner preference.

## December 13 controls before rotation changes

The focused warm rerun revisited two prior failures at seed 101. `liquid-15-full` verified after one automatic repair (15:25, four level passes, worst step 2.5 LU, all stored residuals 0 ms, one source probe abstained). `default-15-p25` blocked before rendering. The run used a dirty checkout without fingerprint replay. Compare matching cells only. The runner uses the lower empirical percentile for p95, so read individual durations for small runs.

The [real FFmpeg controls](../tools/scripts/loudness-regression-corpus.mts) classified all ten cases correctly. In the December blind audition six endpoint steps through 3 LU passed and +5.0/−6.5 LU controls failed. That evidence does not establish a perceptual threshold for one-bar dips or key changes.

## Selection reach

Run `pnpm exec tsx tools/scripts/benchmark/reach.mts` from the repository root with a populated catalog and the frozen manifest. It opens the live SQLite database read-only, evaluates a temporary snapshot and removes it. It only selects tuning tracks and reports aggregate JSON without writing plans or rendering audio. Add `--pool-size 25` for the benchmark's seed-101 sample. The sampled tracks stay fixed across draft seeds. At 25 tracks or fewer, an additional walk tries up to 10,000 strict prefix extensions, stopping a branch at the upper duration bound. This checks the chosen windows only; it is not an exhaustive search of alternative placements.

The audit uses `minRating: 2`, a 15-minute request and seed 101. After pool, key and grid screening it tests ordered pairs, excluding self, duplicate recordings/families and artist-spacing conflicts. It counts harmony **first**, then the first strict selection failure, then the playable-window floor. A pair can have multiple defects. Each pair starts a new timeline; later chain locks and neighboring gains can change eligibility.

December 13, DSP 3.14.0, join policy 3: 338 tuning tracks → 182 after stability (74), rating (11) and whole-track phase (71) exclusions → 160 after grid/key evidence. Of 25,240 directions, 19,806 failed harmony (4,522 two edges away). Of 5,434 remaining, 471 failed window length, 306 overlap excursion, 152 crossfade, 78 energy, 65 gain feasibility and four timing. 4,358 available pairs, up from 4,279. But six history-off 15-minute drafts (liquid, rolling, heavy; seeds 101/102) went from 23 to 21 tracks and 21 to 19 pairs. More available pairs didn't automatically improve variety.

For `--pool-size 25`, 13 tracks survived. Of 156 directions, 130 failed harmony, six crossfaded, one was too short and 19 passed. No first failure was loudness. The walk checked 56 extensions without hitting its cap; longest 10:58, none within the 15-minute readiness window. These are controls for the [next experiments](plans/plan.md), not owner listening verdicts.

## Repeat requests

`pnpm exec tsx tools/scripts/benchmark/rotation.mts` runs strict drafts on a temporary copy of the tuning library. One group per mood (rolling, liquid, heavy) compares seed 101 with the previous successful drafts as explicit references against independent seeds 101/102/103 with empty history. The first 101 request is shared. Add `--minutes 30 --mood rolling` for a longer control. `--render` instead runs three real workflows (rolling by default): seed 101 twice with automatic history and seed 102 with history off. Only verified outputs without invariant violations count toward audio diversity. Each run removes scratch audio and prints aggregate JSON to stdout; redirect it to keep a comparison. Do not combine the two groups as six independent requests.

**Verified repeat control, December 13.** `pnpm exec tsx tools/scripts/benchmark/rotation.mts --render` on the same 338 tuning IDs, DSP 3.14.0, join policy 3, `output-curve-v2`, 15-minute rolling mood and default arc. Both the pre-rotation working tree and the final policy verified 3/3 workflows with zero final interventions or invariant violations. The two identical seed-101 requests tell the difference:

- Before: the first five-track mix did not qualify for history. The second reused all five families, the same opener and all four directed pairs. Both verified first pass.
- After: the first mix verified first pass. The second referenced it and verified after one automatic repair. Across 11 slots there were 11 different recording families, 11 primary artists, nine distinct directed pairs and no repeated opener. Duration errors were +2.1 and +3.5 seconds. The repeat took 171 s vs 80 s before, including repair.
- The history-off seed-102 control verified after one repair in both versions (+33.9 seconds). Overall first-pass verification was 2/3 before and 1/3 after. This small technical control supports automatic rotation, not a claim of better sound or faster delivery. No owner audition or holdout rerun was performed.

**Rejected trial, December 13.** Reducing the total harmony weight from 18 to 10 and comparing whole routes even on the first request improved the six history-free `reach.mts` drafts from 19 to 23 distinct directed track pairs in 26 joins. All 15 rotation drafts were ready. But **0/3** rolling-mood workflows verified, versus **3/3** before. Each still had one intervention after repair. The second seed-101 request repeated the failed first plan because it was ineligible for history. These are two distinct inputs, not three independent failures. This combined trial does not establish which ranking change caused the failures. Retain the original harmonic weight and use whole-route competition for freshness only when history is available. Widening the seeded draw separately also increased consecutive reuse in the fixed-history draft trial.

**Rotation policy 2, 338 tuning IDs.** All 15 short drafts were ready. With explicit successive references, liquid, rolling and heavy each had zero repeated openers, families or pairs across their three mixes (51 slots, 42 joins summed within mood). The prior explicit-history baseline already achieved this. The second liquid draft's duration error improved from 22.9 s to 2.5 s. With empty history and different seeds, the liquid group still reused four families in consecutive mixes. Changing seeds alone is not equivalent to using history.

The liquid 30-minute and rolling 60-minute controls each produced five ready drafts. The three successive liquid mixes used 35 families in 36 slots and 33 distinct pairs in 33 joins. Across the three referenced hours, 72 families filled 73 slots with 70 distinct directed pairs in 70 joins, 57 primary artists and zero consecutive family repeats. The three independent hour seeds used 53 families in 73 slots, 62 distinct pairs, 43 artists and 19 consecutive repeats. Hour drafting took 10–33 seconds locally, with the two whole-route comparisons taking 18–33 seconds. These are within-policy history comparisons, not before/after audio verdicts.

## Commands

```bash
# Freeze the tuning/holdout split once (local catalog)
pnpm exec tsx tools/scripts/benchmark/freeze-holdout.mts

# Run a warm tuning benchmark (use --limit N for a quick smoke run)
pnpm exec tsx tools/scripts/benchmark.mts --mode warm --split tuning

# Match the retained baseline: 13 cells, seed 101 (exit 4 on regression)
pnpm exec tsx tools/scripts/benchmark.mts --mode warm --split tuning --seeds-per-cell 1 --cells default-15-full,default-30-full,liquid-15-full,liquid-30-full,rolling-15-full,dark-15-full,heavy-15-full,default-15-p25,default-30-p60,hard-mixed-bpm-15,hard-loudness-outliers-15,hard-late-drops-15,hard-low-stability-15 --baseline tools/reports/warm-tuning-baseline.json

# Run a cold folder-to-mix benchmark on a synthetic difficult crate
pnpm exec tsx tools/scripts/benchmark.mts --mode cold --crate standard-demo

# Print headline deltas between two runs
pnpm exec tsx tools/scripts/benchmark/compare.mts <runA.json> <runB.json>
```

## Exit codes

| Code | Meaning                                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------------------------------- |
| `0`  | Clean run, all invariants satisfied, within regression tolerances                                                       |
| `2`  | Infrastructure or CLI usage error                                                                                       |
| `3`  | Invariant or determinism break (`planFingerprint` mismatch, contract/entry gain mismatch, or missing unmeasured reason) |
| `4`  | Numeric regression against `--baseline` on tuning split                                                                 |
