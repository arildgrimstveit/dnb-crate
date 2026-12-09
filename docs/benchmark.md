# Quality benchmark & holdout rules

This repository evaluates mix-planning and rendering changes on three separate evidence channels:

1. **Synthetic technical corpora (mandatory CI gate):**
   - `tools/scripts/audio-regression-corpus.mts` (source-deck timing probe)
   - `tools/scripts/processed-deck-corpus.mts` (rendered-master processed timing)
   - `tools/scripts/loudness-regression-corpus.mts` (end-to-end L00–L06 loudness continuity)
   - All three use `tools/scripts/lib/isolated-config.mts` (no local config file needed) and run in the GitHub Actions `audio-corpus` job.

2. **Real-library warm & cold benchmark (`tools/scripts/benchmark.mts`):**
   - Request matrix: `tools/benchmark/matrix.v1.json` (moods, energy arcs, 15/30/60 min durations, 25/60/150/full pool sizes, and difficulty pools, with disjoint `tuning` seeds from 101 and `holdout` seeds from 9001).
   - Versioned report schema (`schemaVersion: 1`): `tools/scripts/benchmark/report.mts`. Reports write to `tools/reports/benchmark/<suite>/<runId>.json` and never overwrite earlier runs.
   - Comparator: `tsx tools/scripts/benchmark/compare.mts <baseline.json> <candidate.json>`.
   - Determinism & contract invariants checked per run: full-plan fingerprint (`planFingerprint` in `packages/catalog/src/planning/plan-fingerprint.ts`), `resolvedJoin.gain.gainDb === entry.gainDb`, and every unmeasured probe join carrying an explicit reason.

3. **Matched-volume listening evidence:**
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
  - Focused 13-cell warm tuning baseline (`tools/reports/benchmark/warm-tuning/20261209T062932Z-5546c63-warm-tuning.json`, commit `5546c63`, 13 cells × seed `101` spanning all 5 moods, 4 arcs, 15/30 min durations, 25/60/full pools, and all 4 hard strata):
    - **`verifiedMixRate`: `15.4%` (`2/13` verified, `10` check-failed, `1` plan-blocked on `hard-low-stability-15`, `0` infra/render errors)**
    - **Joins:** `65` total, **`23` interventions (`35.4%`)**, `0` invariant violations, `planFingerprint` reproduced.
    - **Failure breakdown across the 23 intervention joins:** `5` stored-grid residuals `> 40 ms` (`140 ms`, all `Girl In The Fire -> Rendezvous`), `9` measured endpoint steps `> 2 LU` (`5` severe `> 3 LU`, worst `-6.7 LU`, predicted within `0.0–0.2 LU` — shipped because selection did not gate loudness feasibility), `15` mid-overlap excursions (`-3.2` to `-9.1 LU`), `0` body blasts.
    - **Diversity & runtime:** `47` distinct tracks / `42` distinct artists (`13.9%` tuning pool coverage), p95 request runtime `210 s`, total `30.7 min`.
  - **After Workstream 2 (`W2.0/W2.1/W2.3/W2.4`, report `tools/reports/benchmark/warm-tuning/20261209T072413Z-4157552-warm-tuning.json`, same 13 cells × seed `101`, exit `0` against baseline):**
    - **`verifiedMixRate`: `15.4% → 46.2%` (`+30.8 pp`, `2/13 → 6/13`)**
    - **`interventionRate`: `35.4% → 13.6%` (`-21.8 pp`, `23/65 → 8/59`)**
    - **`worstAbsLevelStepLu`: `6.7 LU → 2.4 LU` (`-4.30 LU`; zero severe `> 3 LU` handover steps)**
    - **`storedGridResidualMs > 40 ms`: `5 → 0`**; **`probeFailJoins`: `5 → 0`** (`probePass`: `30 → 35`)
    - **`poolCoverage`: `13.9% → 12.4%` (`-1.5 pp`, within `<= 5 pp` budget)**; **`p95RequestRuntimeMs`: `210 s → 205 s` (`-4.8 s`)**; **`invariantViolations`: `0`**

## Commands

```bash
# Freeze the tuning/holdout split once (local catalog)
pnpm exec tsx tools/scripts/benchmark/freeze-holdout.mts

# Run a warm tuning benchmark (use --limit N for a quick smoke run)
pnpm exec tsx tools/scripts/benchmark.mts --mode warm --split tuning

# Compare against a prior tuning baseline (exit 4 on regression)
pnpm exec tsx tools/scripts/benchmark.mts --mode warm --split tuning --baseline tools/reports/benchmark/warm-tuning/<runId>.json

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
