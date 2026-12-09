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
- Initial smoke evidence:
  - Cold synthetic demo (`standard-demo`, 6 min): `1/1` verified in `34 s`, `0` interventions, `0.00 LU` step, `0` invariant violations.
  - Warm tuning smoke (`default-15-full`, seeds `101` & `102`): `2/2` verified (`8` joins, `0` interventions, `8/8` level pass, worst `2.00 LU`, `0` invariant violations, full `planFingerprint` reproduced). Full tuning + baseline holdout run (`W1.8`) ready to execute via the commands below.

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
