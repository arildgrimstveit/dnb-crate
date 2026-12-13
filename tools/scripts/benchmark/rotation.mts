/** Compare repeated requests on the same tuning pool. Only --render counts verified audio. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { createCatalogRuntime } from "../../../packages/catalog/src/index.ts";
import { primaryArtistKey } from "../../../packages/catalog/src/planning/shared.ts";
import { planDurationMs } from "../../../packages/catalog/src/planning/timeline.ts";
import {
  loadConfig,
  recordingFamilyKeyFrom,
  type CreateSetPlanInput,
  type Track,
} from "../../../packages/domain/src/index.ts";
import { runWorkflowRequest } from "../benchmark.mts";
import { buildIsolatedConfig } from "../lib/isolated-config.mts";
import { loadHoldoutManifest } from "./freeze-holdout.mts";
import { currentVersionIdentities, readGitInfo } from "./report.mts";

const { values } = parseArgs({
  options: {
    render: { type: "boolean" },
    mood: { type: "string" },
    minutes: { type: "string", default: "15" },
  },
});
const minutes = Number(values.minutes);
if (!Number.isInteger(minutes) || minutes < 1 || minutes > 480)
  throw new Error("--minutes must be 1–480");
const manifest = await loadHoldoutManifest();
const ids = new Set(manifest.tracks.filter((t) => t.split === "tuning").map((t) => t.trackId));
const config = loadConfig();

function diversity(sets: Track[][]) {
  const families = sets.map((set) => set.map(recordingFamilyKeyFrom));
  const pairs = families.flatMap((set) =>
    set.slice(1).map((id, i) => JSON.stringify([set[i], id])),
  );
  const artists = new Map<string, number>();
  for (const t of sets.flat()) {
    const artist = primaryArtistKey(t);
    if (artist) artists.set(artist, (artists.get(artist) ?? 0) + 1);
  }
  return {
    mixes: sets.length,
    slots: families.flat().length,
    families: new Set(families.flat()).size,
    joins: pairs.length,
    pairs: new Set(pairs).size,
    repeatedOpeners: sets.length - new Set(families.map((f) => f[0])).size,
    artists: artists.size,
    mostArtistSlots: Math.max(0, ...artists.values()),
    previousMixRepeats: families
      .slice(1)
      .reduce((sum, f, i) => sum + f.filter((id) => families[i]!.includes(id)).length, 0),
  };
}

async function measure(mood: string) {
  const scratch = await mkdtemp(path.join(tmpdir(), "dnb-rotation-"));
  try {
    const databasePath = path.join(scratch, "catalog.sqlite");
    const outputRoot = path.join(scratch, "output");
    const live = new DatabaseSync(config.databasePath, { readOnly: true });
    try {
      await backup(live, databasePath);
    } finally {
      live.close();
    }
    const snapshot = new DatabaseSync(databasePath);
    try {
      snapshot.exec(`DELETE FROM worker_owner; DELETE FROM render_jobs; DELETE FROM analysis_jobs; DELETE FROM mix_workflows;
        DELETE FROM transition_feedback; DELETE FROM hour_feedback; DELETE FROM approved_recipes; DELETE FROM set_plans;`);
    } finally {
      snapshot.close();
    }
    const runtime = createCatalogRuntime(
      buildIsolatedConfig({
        databasePath,
        outputRoot,
        libraryRoots: config.libraryRoots,
        analysis: { defaultEngine: "dnb-crate-dsp", keyAnalysis: "off" },
      }),
      undefined,
      { passive: !values.render },
    );
    try {
      const catalog = runtime.repository.listAll();
      const byId = new Map(catalog.map((t) => [t.id, t]));
      const exclude = runtime.db.prepare("UPDATE tracks SET rating=1 WHERE id=?");
      runtime.db.transaction(() => {
        for (const t of catalog) if (!ids.has(t.id)) exclude.run(t.id);
      })();
      const runs = [];
      const accepted: Track[][] = [];
      const references: string[] = [];
      // First request is shared. Run rolling requests before the independent
      // history-off controls so the latter cannot enter automatic history.
      const requests = values.render ? [101, 101, 102] : [101, 101, 101, 102, 103];
      for (const [i, seed] of requests.entries()) {
        const rolling = seed === 101;
        const brief: CreateSetPlanInput = {
          name: `rotation-${mood}-${i}`,
          seed,
          targetDurationMinutes: minutes,
          preferredMoods: [mood],
          minRating: 2,
          qualityPolicy: "strict",
          variety: {
            history: rolling ? "auto" : "off",
            referencePlanIds: rolling && !values.render ? [...references] : [],
          },
        };
        const started = Date.now();
        const audio = values.render
          ? await runWorkflowRequest({
              runtime,
              outputRoot,
              cellId: brief.name,
              seed,
              mood,
              arcName: "default",
              brief,
              requestToken: crypto.randomUUID(),
              poolSize: ids.size,
              keepAudio: false,
              verifyDeterminism: false,
            })
          : null;
        const draft = audio ? null : runtime.service.createSetPlan(brief, ids);
        const stored = audio?.planId ? runtime.setPlans.findById(audio.planId) : draft;
        const ok = audio
          ? audio.outcome === "verified" && !audio.invariants.violations.length
          : draft?.quality.readyForAudition;
        if (ok && !stored) throw new Error("Missing completed plan");
        const tracks = (stored?.plan.entries ?? []).map((e) => {
          if (!ids.has(e.trackId)) throw new Error("Non-tuning track in plan");
          return byId.get(e.trackId)!;
        });
        if (rolling && ok && stored) references.unshift(stored.plan.id);
        accepted.push(ok ? tracks : []);
        const duration = stored ? planDurationMs(stored.plan.entries, stored.plan) : null;
        runs.push({
          seed,
          history: stored?.explanation.variety?.referencePlanIds.length,
          outcome: audio?.outcome ?? (ok ? "ready" : "blocked"),
          repairs: audio?.repairAttempts,
          interventions: audio?.joins.filter((j) => j.intervention).length,
          blockingCodes: audio?.blockingCodes,
          failedJoins: audio?.joins
            .filter((j) => j.intervention)
            .map(
              ({
                order,
                barCount,
                storedGridResidualMs,
                measuredLevelStepLu,
                levelStepStatus,
                overlapExcursionLu,
                bodyStepLu,
              }) => ({
                order,
                barCount,
                storedGridResidualMs,
                measuredLevelStepLu,
                levelStepStatus,
                overlapExcursionLu,
                bodyStepLu,
              }),
            ),
          violations: audio?.invariants.violations,
          slots: tracks.length,
          openerCandidates: stored?.explanation.openerSearch?.length,
          shortBlends: stored?.plan.entries.filter(
            (e) => e.transitionToNext?.parameters.barCount === 8,
          ).length,
          deltaMs: duration == null ? null : duration - minutes * 60_000,
          elapsedMs: Date.now() - started,
        });
        console.error(mood, i + 1, runs.at(-1)?.outcome);
      }
      const group = (rolling: boolean) =>
        diversity(
          accepted.filter((set, i) => set.length && (!i || (requests[i] === 101) === rolling)),
        );
      return { mood, runs, rolling: group(true), fixed: group(false) };
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const results = [];
for (const mood of values.mood
  ? [values.mood]
  : values.render
    ? ["rolling"]
    : ["rolling", "liquid", "heavy"])
  results.push(await measure(mood));
console.log(
  JSON.stringify(
    {
      git: readGitInfo(),
      versions: currentVersionIdentities(),
      manifest: manifest.manifestSha256,
      minutes,
      mode: values.render ? "verified" : "draft",
      results,
    },
    null,
    2,
  ),
);
