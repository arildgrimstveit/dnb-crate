/** Tuning-only selection funnel. No renders, analysis, history or approved recipes. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

import { createCatalogRuntime, draftSetPlan } from "../../../packages/catalog/src/index.ts";
import { compilePlanningConstraints } from "../../../packages/catalog/src/planning/constraints.ts";
import { buildPlanningPool } from "../../../packages/catalog/src/planning/pool.ts";
import {
  hasShortPlayable,
  makeEntryRebuilder,
  makeSelectionQualityCheck,
  respectsSpacing,
} from "../../../packages/catalog/src/planning/selection.ts";
import {
  planDurationMs,
  type TimelineAnalysis,
} from "../../../packages/catalog/src/planning/timeline.ts";
import {
  DEFAULT_ARTIST_REPEAT_SPACING,
  ENERGY_ARC_PRESETS,
  MIN_KEY_CONFIDENCE,
  camelotDistance,
  durationQualityWindowMs,
  harmonicRelation,
  isConservativeHarmonic,
  loadConfig,
  recordingFamilyKeyFrom,
  resolveCanonicalKeyConfidence,
  type Track,
} from "../../../packages/domain/src/index.ts";
import { loadHoldoutManifest, seededUnit } from "./freeze-holdout.mts";
import { currentVersionIdentities, readGitInfo } from "./report.mts";

const manifest = await loadHoldoutManifest();
const tuning = manifest.tracks.filter((t) => t.split === "tuning").map((t) => t.trackId);
const { values } = parseArgs({ options: { "pool-size": { type: "string" } } });
const size = Number(values["pool-size"] ?? tuning.length);
if (!Number.isInteger(size) || size < 1 || size > tuning.length) {
  throw new Error(`--pool-size must be between 1 and ${tuning.length}`);
}
const brief = { name: "reach", targetDurationMinutes: 15, minRating: 2, seed: 101 };
const ids = new Set(
  tuning
    .sort((a, b) => seededUnit(brief.seed, a) - seededUnit(brief.seed, b) || a.localeCompare(b))
    .slice(0, size),
);
const config = loadConfig();
const scratch = await mkdtemp(path.join(tmpdir(), "dnb-reach-"));
try {
  const databasePath = path.join(scratch, "snapshot.sqlite");
  const live = new DatabaseSync(config.databasePath, { readOnly: true });
  try {
    await backup(live, databasePath);
  } finally {
    live.close();
  }
  const runtime = createCatalogRuntime({ ...config, databasePath }, undefined, { passive: true });
  try {
    const catalog = runtime.repository.listAll().filter((t) => ids.has(t.id));
    const analyses = new Map<string, TimelineAnalysis>();
    for (const track of catalog) {
      const analysis = runtime.service.toTimeline(track);
      if (analysis) analyses.set(track.id, analysis);
    }
    const { pool, rejected } = buildPlanningPool(catalog, brief, {
      analyses,
      requiredIds: [],
      targetDurationMs: 900_000,
    });
    const series = new Map(pool.map((t) => [t.id, runtime.service.loudnessSeriesFor(t.id)]));
    const loudnessSeries = (id: string) => series.get(id) ?? null;
    const eligible = pool.filter(
      (t) =>
        t.camelotKey &&
        analyses.get(t.id)?.gridOk &&
        resolveCanonicalKeyConfidence(t, {
          musicalKey: t.musicalKey,
          keyConfidence: analyses.get(t.id)?.keyConfidence ?? null,
        }) >= MIN_KEY_CONFIDENCE,
    );
    const spacing = DEFAULT_ARTIST_REPEAT_SPACING;
    const { rebuildEntriesOrNull } = makeEntryRebuilder(analyses, {
      loudnessSeries,
      seed: brief.seed,
    });
    const check = makeSelectionQualityCheck({
      qualityPolicy: "strict",
      compiled: compilePlanningConstraints([], {}),
      recipeLookup: { listForPair: () => [] },
      analyses,
      spacing,
      rebuildEntriesOrNull,
      loudnessSeries,
    });
    const outcomes: Record<string, number> = {};
    let twoStep = 0;
    const distinct = (a: Track, b: Track) =>
      a.id !== b.id &&
      (!a.recordingKey || a.recordingKey !== b.recordingKey) &&
      recordingFamilyKeyFrom(a) !== recordingFamilyKeyFrom(b);
    function evaluate(sequence: Track[]) {
      const reason = check(sequence);
      if (reason) return reason;
      const entries = rebuildEntriesOrNull(sequence);
      if (!entries || hasShortPlayable(entries, sequence)) return "SHORT_WINDOW";
      return planDurationMs(entries, { rateRegionsVersion: 2 });
    }
    const exits = eligible
      .map((a) => {
        let count = 0;
        for (const b of eligible) {
          if (!distinct(a, b) || !respectsSpacing(b, [a], spacing)) continue;
          const harmonic = isConservativeHarmonic(harmonicRelation(a.camelotKey, b.camelotKey));
          if (!harmonic && camelotDistance(a.camelotKey, b.camelotKey) === 2) twoStep++;
          const result = harmonic ? evaluate([a, b]) : "HARMONY";
          const reason = typeof result === "number" ? "available" : result;
          outcomes[reason] = (outcomes[reason] ?? 0) + 1;
          if (reason === "available") count++;
        }
        return count;
      })
      .sort((a, b) => a - b);
    // A bounded cross-check for small crates. Rebuild each prefix: a pair
    // considered in isolation need not play the same in a chain.
    const routes = { evaluated: 0, capped: false, inDurationWindow: 0, longestMs: 0 };
    const targetMs = brief.targetDurationMinutes * 60_000;
    const tolerance = durationQualityWindowMs(targetMs);
    function extend(prefix: Track[]) {
      const last = prefix.at(-1)!;
      for (const next of eligible) {
        if (
          !isConservativeHarmonic(harmonicRelation(last.camelotKey, next.camelotKey)) ||
          !prefix.every((t) => distinct(t, next)) ||
          !respectsSpacing(next, prefix, spacing)
        )
          continue;
        if (routes.evaluated >= 10_000) {
          routes.capped = true;
          return;
        }
        routes.evaluated++;
        const sequence = [...prefix, next];
        const duration = evaluate(sequence);
        if (typeof duration !== "number") continue;
        routes.longestMs = Math.max(routes.longestMs, duration);
        if (Math.abs(duration - targetMs) <= tolerance) routes.inDurationWindow++;
        if (duration < targetMs + tolerance) extend(sequence);
      }
    }
    if (size <= 25) for (const first of eligible) extend([first]);
    const poolReasons: Record<string, number> = {};
    for (const { reason } of rejected) poolReasons[reason] = (poolReasons[reason] ?? 0) + 1;
    const steady = draftSetPlan(
      catalog,
      { ...brief, requestedArc: [...ENERGY_ARC_PRESETS.steady] },
      analyses,
      { loudnessSeries },
    );
    const drafts = [];
    const tracks = new Set<string>();
    const pairs = new Set<string>();
    for (const seed of [101, 102]) {
      for (const mood of ["liquid", "rolling", "heavy"]) {
        const draft = draftSetPlan(catalog, { ...brief, seed, preferredMoods: [mood] }, analyses, {
          loudnessSeries,
        });
        const entries = draft.plan.entries;
        entries.forEach(({ trackId }, i) => {
          tracks.add(trackId);
          if (i) pairs.add(`${entries[i - 1]!.trackId}->${trackId}`);
        });
        drafts.push({
          seed,
          mood,
          entries: entries.length,
          partial: draft.partial,
          reasons: draft.partialReasons,
        });
      }
    }
    const mid = Math.floor(exits.length / 2);
    console.log(
      JSON.stringify(
        {
          git: readGitInfo(),
          versions: currentVersionIdentities(),
          manifest: manifest.manifestSha256,
          tuning: tuning.length,
          sampled: size,
          found: catalog.length,
          pool: pool.length,
          rejected: poolReasons,
          eligible: eligible.length,
          withSeries: eligible.filter((t) => loudnessSeries(t.id)).length,
          outcomes,
          twoStepAmongHarmonyRejections: twoStep,
          ...(size <= 25 ? { routes } : {}),
          noExit: exits.filter((x) => !x).length,
          medianExits: exits.length
            ? (exits[mid]! + exits[Math.floor((exits.length - 1) / 2)]!) / 2
            : null,
          steady: {
            entries: steady.plan.entries.length,
            durationMs: planDurationMs(steady.plan.entries, steady.plan),
            partial: steady.partial,
            reasons: steady.partialReasons,
            repair: steady.explanation.repairSearch,
          },
          drafts,
          distinctTracks: tracks.size,
          distinctPairs: pairs.size,
        },
        null,
        2,
      ),
    );
  } finally {
    await runtime.close();
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
