/**
 * W1.5: repeatable warm & cold benchmark runner with versioned reports,
 * invariant enforcement, holdout protection, and baseline regression gates.
 *
 * Modes:
 *   --mode warm --split tuning|holdout [--milestone NAME] [--limit N]
 *               [--matrix FILE] [--baseline REPORT] [--keep-audio]
 *   --mode cold (--crate standard-demo|late-drops|mixed-bpm|duplicate-edits|quiet-intros|tiny-3-track|unicode-spaces | --folder DIR)
 *               [--duration-min N] [--seed N] [--keep-audio]
 *
 * Exit codes:
 *   0 — clean
 *   2 — infrastructure / CLI usage error
 *   3 — invariant or determinism violation
 *   4 — numeric regression against --baseline (tuning split only)
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  loadConfig,
  type CreateSetPlanInput,
  type SetPlanV1,
} from "../../packages/domain/src/index.ts";
import {
  createCatalogRuntime,
  planFingerprint,
  type CatalogRuntime,
} from "../../packages/catalog/src/index.ts";
import { artistKey } from "../../packages/catalog/src/planning/shared.ts";
import { hashRubberbandCli } from "../../packages/catalog/src/render/engine-identity.ts";
import {
  createNodeProcessRunner,
  detectFfmpeg,
  resolveRubberbandCli,
} from "../../packages/audio-renderer/src/index.ts";
import { buildIsolatedConfig } from "./lib/isolated-config.mts";
import {
  currentVersionIdentities,
  makeRunId,
  readBenchmarkReport,
  readGitInfo,
  writeBenchmarkReport,
  type BenchmarkJoinRecord,
  type BenchmarkReportV1,
  type BenchmarkRequestResult,
  type BenchmarkTotals,
} from "./benchmark/report.mts";
import { formatBenchmarkComparison } from "./benchmark/compare.mts";
import {
  DEFAULT_HOLDOUT_PATH,
  loadHoldoutManifest,
  recordHoldoutExposure,
  seededUnit,
} from "./benchmark/freeze-holdout.mts";
import { generateSyntheticCrate, type SyntheticCrateClass } from "./benchmark/synthetic-crates.mts";

type BenchmarkMatrixV1 = {
  schemaVersion: 1;
  seeds: { tuning: number[]; holdout: number[] };
  tolerances: {
    maxVerifiedRateDrop: number;
    maxInterventionRateIncrease: number;
    maxCoverageDrop: number;
    maxP95RuntimeMultiplier: number;
    maxP95RuntimeGraceMs: number;
  };
  arcs: Record<string, Array<{ atFraction: number; targetEnergy: number }>>;
  cells: Array<{
    id: string;
    mood: string | null;
    arc: string;
    durationMinutes: number;
    pool: string;
  }>;
};

function assertMatrixV1(raw: unknown): BenchmarkMatrixV1 {
  if (raw == null || typeof raw !== "object") {
    throw new Error("Benchmark matrix must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || !Array.isArray(obj.cells)) {
    throw new Error("Invalid benchmark matrix (expected schemaVersion 1)");
  }
  return obj as BenchmarkMatrixV1;
}

async function dirSizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await dirSizeBytes(full);
      } else {
        const info = await stat(full).catch(() => null);
        if (info) total += info.size;
      }
    }
  } catch {
    return 0;
  }
  return total;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)));
  return sorted[idx]!;
}

function checkPlanInvariants(
  plan: SetPlanV1 | null,
  joins: BenchmarkJoinRecord[],
): BenchmarkRequestResult["invariants"] {
  const violations: string[] = [];
  let contractGainMatchesEntry = true;
  if (plan) {
    for (const entry of plan.entries) {
      const params = entry.transitionToNext?.parameters as Record<string, unknown> | undefined;
      const contract = params?.resolvedJoin as { gain?: { gainDb?: number } } | undefined;
      if (contract?.gain?.gainDb != null && Math.abs(contract.gain.gainDb - entry.gainDb) > 1e-6) {
        contractGainMatchesEntry = false;
        violations.push(
          `entry ${entry.order} contract gain ${contract.gain.gainDb} != entry gain ${entry.gainDb}`,
        );
      }
    }
  }
  let everyUnmeasuredHasReason = true;
  for (const join of joins) {
    if (
      join.probeStatus === "unmeasured" &&
      (!join.probeReason || join.probeReason.trim() === "")
    ) {
      everyUnmeasuredHasReason = false;
      violations.push(`join ${join.order} probeStatus=unmeasured without probeReason`);
    }
  }
  return { contractGainMatchesEntry, everyUnmeasuredHasReason, violations };
}

function computeTotals(
  requests: BenchmarkRequestResult[],
  poolTrackCount: number,
  totalRuntimeMs: number,
): BenchmarkTotals {
  const attempted = requests.length;
  const verified = requests.filter((r) => r.outcome === "verified").length;
  const checkFailed = requests.filter((r) => r.outcome === "check-failed").length;
  const planBlocked = requests.filter((r) => r.outcome === "plan-blocked").length;
  const renderFailed = requests.filter((r) => r.outcome === "render-failed").length;
  const infrastructure = requests.filter((r) => r.outcome === "infrastructure").length;

  const allJoins = requests.flatMap((r) => r.joins);
  const interventionJoins = allJoins.filter((j) => j.intervention).length;

  const trackCounts = new Map<string, number>();
  const artistCounts = new Map<string, number>();
  const pairCounts = new Map<string, number>();
  for (const req of requests) {
    for (const id of req.distinctTrackIds) {
      trackCounts.set(id, (trackCounts.get(id) ?? 0) + 1);
    }
    for (const artist of req.distinctArtistKeys) {
      artistCounts.set(artist, (artistCounts.get(artist) ?? 0) + 1);
    }
    for (const pair of req.pairKeys) {
      pairCounts.set(pair, (pairCounts.get(pair) ?? 0) + 1);
    }
  }

  let worstAbsStep: number | null = null;
  for (const j of allJoins) {
    if (j.measuredLevelStepLu != null) {
      const mag = Math.abs(j.measuredLevelStepLu);
      worstAbsStep = worstAbsStep == null ? mag : Math.max(worstAbsStep, mag);
    }
  }

  const plannedErrors = requests
    .map((r) => r.plannedDurationErrorMs)
    .filter((v): v is number => v != null)
    .map((v) => Math.abs(v));
  const renderedErrors = requests
    .map((r) => r.renderedDurationErrorMs)
    .filter((v): v is number => v != null)
    .map((v) => Math.abs(v));

  const invariantViolations = requests.reduce(
    (sum, r) => sum + r.invariants.violations.length + (r.fingerprintReproduced === false ? 1 : 0),
    0,
  );

  return {
    requestsAttempted: attempted,
    verifiedCount: verified,
    verifiedMixRate: attempted === 0 ? 0 : Number((verified / attempted).toFixed(4)),
    outcomes: { verified, checkFailed, planBlocked, renderFailed, infrastructure },
    joinsTotal: allJoins.length,
    interventionJoins,
    interventionRate:
      allJoins.length === 0 ? 0 : Number((interventionJoins / allJoins.length).toFixed(4)),
    levelPassJoins: allJoins.filter((j) => j.levelStepStatus === "pass").length,
    levelReviewJoins: allJoins.filter((j) => j.levelStepStatus === "review").length,
    levelFailJoins: allJoins.filter((j) => j.levelStepStatus === "fail").length,
    levelUnmeasuredJoins: allJoins.filter((j) => j.levelStepStatus === "unmeasured").length,
    worstAbsLevelStepLu: worstAbsStep == null ? null : Number(worstAbsStep.toFixed(2)),
    probePassJoins: allJoins.filter((j) => j.probeStatus === "pass").length,
    probeReviewJoins: allJoins.filter((j) => j.probeStatus === "review").length,
    probeFailJoins: allJoins.filter((j) => j.probeStatus === "fail").length,
    probeUnmeasuredJoins: allJoins.filter((j) => j.probeStatus === "unmeasured").length,
    distinctTracksUsed: trackCounts.size,
    distinctArtistsUsed: artistCounts.size,
    repeatedTracks: [...trackCounts.values()].filter((c) => c > 1).length,
    repeatedPairs: [...pairCounts.values()].filter((c) => c > 1).length,
    repeatedArtists: [...artistCounts.values()].filter((c) => c > 1).length,
    poolCoverage:
      poolTrackCount === 0 ? 0 : Number(Math.min(1, trackCounts.size / poolTrackCount).toFixed(4)),
    medianPlannedDurationErrorMs: median(plannedErrors),
    medianRenderedDurationErrorMs: median(renderedErrors),
    totalRuntimeMs,
    p95RequestRuntimeMs: p95(requests.map((r) => r.timingsMs.total)),
    peakScratchBytes: requests.reduce((max, r) => Math.max(max, r.diskBytes.peakScratch), 0),
    totalOutputBytes: requests.reduce((sum, r) => sum + r.diskBytes.output, 0),
    invariantViolations,
  };
}

export async function runWorkflowRequest(input: {
  runtime: CatalogRuntime;
  outputRoot: string;
  cellId: string;
  seed: number;
  mood: string | null;
  arcName: string;
  brief: CreateSetPlanInput;
  requestToken: string;
  poolSize: number;
  keepAudio: boolean;
  verifyDeterminism: boolean;
  commandsUsed?: number;
}): Promise<BenchmarkRequestResult> {
  const started = Date.now();
  const { runtime } = input;
  const row = runtime.workflows.start({ brief: input.brief, requestToken: input.requestToken });
  runtime.workflows.canRun = () => true;
  runtime.workflows.kick();

  const done = await runtime.workflows.wait(row.id);
  const totalMs = Date.now() - started;

  let plan: SetPlanV1 | null = null;
  let fingerprint: string | null = null;
  let fingerprintReproduced: boolean | null = null;
  if (done.planId) {
    try {
      plan = runtime.service.getSetPlan(done.planId);
      fingerprint = planFingerprint(plan);
      if (input.verifyDeterminism && (done.loudnessRepairs?.length ?? 0) === 0) {
        const replay = runtime.service.createSetPlan({
          ...input.brief,
          name: `${input.brief.name} (determinism probe)`,
          replayFromPlanId: plan.id,
        });
        fingerprintReproduced = planFingerprint(replay.plan) === fingerprint;
      }
    } catch {
      plan = null;
    }
  }

  const joins: BenchmarkJoinRecord[] = [];
  let checkMs: number | null = null;
  let renderedDurationMs: number | null = done.result?.durationMs ?? null;
  let plannedDurationMs: number | null = null;
  if (done.renderJobId) {
    const job = runtime.renderJobs.findById(done.renderJobId);
    if (job?.status === "succeeded") {
      const checkStart = Date.now();
      const check = await runtime.service.checkRender(done.renderJobId, undefined, {
        audioVerification: "fast",
      });
      checkMs = Date.now() - checkStart;
      renderedDurationMs = check.durationMs;
      plannedDurationMs = check.plannedDurationMs;
      const quality = done.planId ? runtime.service.reportSetPlanQuality(done.planId) : null;
      for (const j of check.joins) {
        const qJoin = quality?.joins[j.order];
        const fallbackReason = qJoin?.fallbackReason ?? null;
        const hardFail =
          j.windowInSilence ||
          (j.storedGridResidualMs != null && Math.abs(j.storedGridResidualMs) > 40) ||
          j.levelStepStatus !== "pass";
        const unexplained = Boolean(qJoin && qJoin.type === "crossfade" && !qJoin.fallbackReason);
        joins.push({
          order: j.order,
          outgoingTitle: j.outgoingTitle,
          incomingTitle: j.incomingTitle,
          template: j.template,
          barCount: j.barCount,
          storedGridResidualMs: j.storedGridResidualMs,
          plannedLevelStepLu: j.plannedLevelStepLu,
          measuredLevelStepLu: j.levelStepLu,
          levelStepStatus: j.levelStepStatus,
          predictedEndpointStepLu: j.predictedEndpointStepLu,
          predictedMinusMeasuredLu: j.predictedMinusMeasuredLu,
          overlapExcursionLu: j.levelCheckDetail?.overlapExcursion?.signedLu ?? null,
          bodyStepLu: j.levelCheckDetail?.body?.stepLu ?? null,
          fallbackReason,
          probeStatus: j.audioStatus,
          probeReason: j.audioUnmeasuredReason,
          intervention: hardFail || unexplained,
        });
      }
    }
  }

  const distinctTrackIds = plan ? [...new Set(plan.entries.map((e) => e.trackId))] : [];
  const tracksById = new Map(runtime.repository.listAll().map((t) => [t.id, t]));
  const distinctArtistKeys = [
    ...new Set(
      distinctTrackIds
        .map((id) => {
          const track = tracksById.get(id);
          return track ? artistKey(track) : null;
        })
        .filter((k): k is string => k != null),
    ),
  ];
  const pairKeys: string[] = [];
  if (plan) {
    for (let i = 0; i + 1 < plan.entries.length; i += 1) {
      pairKeys.push(`${plan.entries[i]!.trackId}->${plan.entries[i + 1]!.trackId}`);
    }
  }

  const outputBytes = await dirSizeBytes(path.join(input.outputRoot, "renders"));
  const peakScratch = await dirSizeBytes(input.outputRoot);
  if (!input.keepAudio) {
    await rm(path.join(input.outputRoot, "renders"), { recursive: true, force: true }).catch(
      () => undefined,
    );
    await rm(path.join(input.outputRoot, "cache"), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }

  const targetMs = input.brief.targetDurationMinutes
    ? input.brief.targetDurationMinutes * 60_000
    : (input.brief.targetDurationMs ?? 3_600_000);
  const outcome: BenchmarkRequestResult["outcome"] =
    done.status === "succeeded" && done.result?.verified
      ? "verified"
      : done.stage === "plan" || done.stage === "validate" || done.status === "blocked"
        ? "plan-blocked"
        : done.stage === "render"
          ? "render-failed"
          : done.stage === "check"
            ? "check-failed"
            : "infrastructure";

  const invariants = checkPlanInvariants(plan, joins);

  return {
    cellId: input.cellId,
    seed: input.seed,
    durationMinutes: targetMs / 60_000,
    mood: input.mood,
    arc: input.arcName,
    poolSize: input.poolSize,
    outcome,
    workflowStatus: done.status,
    blockingCodes: done.issues.filter((i) => i.severity === "error").map((i) => i.code),
    planFingerprint: fingerprint,
    fingerprintReproduced,
    plannedDurationMs,
    renderedDurationMs,
    plannedDurationErrorMs: plannedDurationMs == null ? null : plannedDurationMs - targetMs,
    renderedDurationErrorMs:
      renderedDurationMs == null || plannedDurationMs == null
        ? null
        : renderedDurationMs - plannedDurationMs,
    trackCount: plan?.entries.length ?? 0,
    distinctTrackIds,
    distinctArtistKeys,
    pairKeys,
    repairAttempts: (done.loudnessRepairs?.length ?? 0) + (done.repairs?.length ?? 0),
    joins,
    invariants,
    timingsMs: { total: totalMs, plan: null, render: null, check: checkMs },
    diskBytes: { peakScratch, output: outputBytes },
    planId: done.planId,
    renderJobId: done.renderJobId,
    listenKept: input.keepAudio,
    ...(input.commandsUsed != null ? { commandsUsed: input.commandsUsed } : {}),
  };
}

function selectPoolTrackIds(
  runtime: CatalogRuntime,
  splitTrackIds: string[],
  poolSpec: string,
  seed: number,
): Set<string> {
  if (poolSpec === "full") {
    return new Set(splitTrackIds);
  }
  if (poolSpec.startsWith("size:")) {
    const target = Number(poolSpec.slice("size:".length));
    const ordered = [...splitTrackIds].sort(
      (a, b) => seededUnit(seed, a) - seededUnit(seed, b) || a.localeCompare(b),
    );
    return new Set(ordered.slice(0, Math.min(target, ordered.length)));
  }
  const splitSet = new Set(splitTrackIds);
  const all = runtime.repository.listAll().filter((t) => splitSet.has(t.id) && !t.fileMissing);
  if (poolSpec === "difficulty:mixed-bpm") {
    const picked = all.filter((t) => t.bpm != null && (t.bpm <= 172 || t.bpm >= 175.5));
    return new Set((picked.length >= 12 ? picked : all).map((t) => t.id));
  }
  if (poolSpec === "difficulty:loudness-outliers") {
    const scored = all
      .map((t) => {
        const analysis = runtime.analyses.findByTrackId(t.id);
        const summary = runtime.analyses.getLoudnessSummary(t.id);
        const gap =
          analysis?.integratedLufs != null && summary?.medianShortTermLufs != null
            ? Math.abs(summary.medianShortTermLufs - analysis.integratedLufs)
            : 0;
        return { id: t.id, gap };
      })
      .sort((a, b) => b.gap - a.gap || a.id.localeCompare(b.id));
    return new Set(scored.slice(0, Math.min(60, scored.length)).map((s) => s.id));
  }
  if (poolSpec === "difficulty:late-drops") {
    const scored = all
      .map((t) => {
        const analysis = runtime.analyses.findByTrackId(t.id);
        const drop = analysis?.sections.find((s) => s.type === "drop");
        return { id: t.id, dropMs: drop?.startMs ?? 0 };
      })
      .sort((a, b) => b.dropMs - a.dropMs || a.id.localeCompare(b.id));
    return new Set(scored.slice(0, Math.min(60, scored.length)).map((s) => s.id));
  }
  if (poolSpec === "difficulty:low-stability") {
    const scored = all
      .map((t) => {
        const analysis = runtime.analyses.findByTrackId(t.id);
        return { id: t.id, stability: analysis?.tempoStability ?? 1 };
      })
      .sort((a, b) => a.stability - b.stability || a.id.localeCompare(b.id));
    return new Set(scored.slice(0, Math.min(60, scored.length)).map((s) => s.id));
  }
  return new Set(splitTrackIds);
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const mode = opt("--mode") as "warm" | "cold" | undefined;
  if (mode !== "warm" && mode !== "cold") {
    console.error(
      "Usage: tsx tools/scripts/benchmark.mts --mode warm --split tuning|holdout [--milestone NAME] [--limit N] | --mode cold (--crate CLASS | --folder DIR)",
    );
    process.exit(2);
  }

  const keepAudio = args.includes("--keep-audio");
  const limitRaw = opt("--limit");
  const limit = limitRaw != null ? Number(limitRaw) : null;
  const seedsPerCellRaw = opt("--seeds-per-cell");
  const seedsPerCell = seedsPerCellRaw != null ? Number(seedsPerCellRaw) : null;
  const cellsArg = opt("--cells");
  const cellFilter = cellsArg
    ? new Set(
        cellsArg
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : null;
  const baselinePath = opt("--baseline");
  const git = readGitInfo();
  const runner = createNodeProcessRunner();
  const binaries = await detectFfmpeg(runner, { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" });
  const rbPath = resolveRubberbandCli();
  const rbSha = hashRubberbandCli(rbPath);

  const runStarted = Date.now();

  if (mode === "cold") {
    const crateClass = opt("--crate") as SyntheticCrateClass | undefined;
    const folderArg = opt("--folder");
    if (!crateClass && !folderArg) {
      console.error("--mode cold requires --crate <class> or --folder <dir>");
      process.exit(2);
    }
    const durationMin = Number(opt("--duration-min") ?? 6);
    const seed = Number(opt("--seed") ?? 101);
    const scratch = path.join(os.tmpdir(), `dnb-bench-cold-${crypto.randomUUID().slice(0, 8)}`);
    await mkdir(scratch, { recursive: true });
    try {
      let folder = folderArg ?? "";
      let generatedTracks: Array<{ title: string; musicalKey: string }> = [];
      if (crateClass) {
        const gen = await generateSyntheticCrate(crateClass, path.join(scratch, "crates"));
        folder = gen.folder;
        generatedTracks = gen.tracks.map((t) => ({ title: t.title, musicalKey: t.musicalKey }));
      }
      const dbPath = path.join(scratch, "cold.sqlite");
      const outRoot = path.join(scratch, "output");
      const config = buildIsolatedConfig({
        databasePath: dbPath,
        libraryRoots: [folder],
        outputRoot: outRoot,
        logLevel: "error",
        analysis: { defaultEngine: "dnb-crate-dsp", keyAnalysis: "off" },
      });
      const runtime = createCatalogRuntime(config);
      try {
        // For synthetic crates, seed generator-known manual keys after an
        // initial scan so KeyFinder stays optional (matches W4.6 rule).
        if (generatedTracks.length > 0) {
          await runtime.service.scanLibrary();
          const byTitle = new Map(generatedTracks.map((t) => [t.title, t.musicalKey]));
          for (const track of runtime.repository.listAll()) {
            const key = byTitle.get(track.title);
            if (key) {
              runtime.service.updateTrackMetadata(track.id, { musicalKey: key });
            }
          }
        }
        const suite = `cold-${crateClass ?? "folder"}`;
        const runId = makeRunId(suite, git.shortSha);
        const trackCount = runtime.repository.listAll().length;
        const result = await runWorkflowRequest({
          runtime,
          outputRoot: outRoot,
          cellId: crateClass ?? "custom-folder",
          seed,
          mood: null,
          arcName: "steady",
          brief: {
            name: `Cold benchmark ${crateClass ?? "folder"}`,
            targetDurationMinutes: durationMin,
            seed,
            qualityPolicy: "strict",
          },
          requestToken: `${runId}:cold:${seed}`,
          poolSize: trackCount,
          keepAudio,
          verifyDeterminism: true,
          commandsUsed: 1,
        });
        const totalRuntimeMs = Date.now() - runStarted;
        const totals = computeTotals(
          [result],
          Math.max(trackCount, result.trackCount),
          totalRuntimeMs,
        );
        const report: BenchmarkReportV1 = {
          schemaVersion: 1,
          runId,
          createdAt: new Date().toISOString(),
          suite,
          mode: "cold",
          split: "cold",
          milestone: opt("--milestone") ?? null,
          git,
          versions: currentVersionIdentities(),
          binaries: {
            ffmpegVersion: binaries?.ffmpegVersion ?? null,
            ffprobeVersion: binaries?.ffprobeVersion ?? null,
            rubberbandSha256: rbSha,
          },
          catalog: {
            snapshotSha256: null,
            trackCount: runtime.repository.listAll().length,
            poolTrackCount: runtime.repository.listAll().length,
            analysisIdentityHash: null,
          },
          requests: [result],
          totals,
        };
        const written = await writeBenchmarkReport(report);
        console.log(JSON.stringify({ reportPath: written, runId, totals }, null, 2));
        if (totals.invariantViolations > 0) process.exit(3);
      } finally {
        await runtime.close();
      }
    } finally {
      if (!keepAudio) {
        await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return;
  }

  // Warm mode
  const split = opt("--split") as "tuning" | "holdout" | undefined;
  if (split !== "tuning" && split !== "holdout") {
    console.error("--mode warm requires --split tuning|holdout");
    process.exit(2);
  }
  const milestone = opt("--milestone") ?? null;
  if (split === "holdout" && !milestone) {
    console.error("Refusing --split holdout without --milestone <name> (W1.4 holdout protection).");
    process.exit(2);
  }

  const matrixPath = opt("--matrix") ?? path.join("tools", "benchmark", "matrix.v1.json");
  const matrix = assertMatrixV1(JSON.parse(await readFile(matrixPath, "utf8")));
  const holdout = await loadHoldoutManifest(opt("--holdout") ?? DEFAULT_HOLDOUT_PATH);
  const splitTrackIds = holdout.tracks.filter((t) => t.split === split).map((t) => t.trackId);

  const liveConfig = loadConfig();
  const liveDbAbs = path.resolve(liveConfig.databasePath);
  const suite = `warm-${split}`;
  const runId = makeRunId(suite, git.shortSha);

  if (split === "holdout") {
    await recordHoldoutExposure({
      at: new Date().toISOString(),
      runId,
      milestone: milestone!,
      gitSha: git.sha,
      manifestSha256: holdout.manifestSha256,
    });
  }

  const scratch = path.join(os.tmpdir(), `dnb-bench-warm-${runId.slice(0, 18)}`);
  await mkdir(scratch, { recursive: true });
  const baseBackupPath = path.join(scratch, "snapshot-base.sqlite");
  if (path.resolve(baseBackupPath) === liveDbAbs) {
    console.error("Refusing to write benchmark snapshot onto the configured live database.");
    process.exit(2);
  }

  // WAL-safe SQLite backup from the live catalog (read-only on live DB).
  const liveRuntime = createCatalogRuntime(liveConfig, undefined, { passive: true });
  let totalCatalogTracks = 0;
  let analysisIdentityHash: string | null = null;
  try {
    await liveRuntime.db.backup(baseBackupPath);
    const allTracks = liveRuntime.repository.listAll();
    totalCatalogTracks = allTracks.length;
    const identityTokens = allTracks
      .map((t) => {
        const st = liveRuntime.analyses.getStage(t.id, "dsp");
        return `${t.id}:${st?.identity ?? ""}:${st?.contentHash ?? ""}`;
      })
      .sort((a, b) => a.localeCompare(b));
    analysisIdentityHash = createHash("sha256").update(identityTokens.join("\n")).digest("hex");
  } finally {
    await liveRuntime.close();
  }

  const seeds =
    seedsPerCell != null && seedsPerCell > 0
      ? matrix.seeds[split].slice(0, seedsPerCell)
      : matrix.seeds[split];
  const tasks: Array<{
    cell: (typeof matrix.cells)[number];
    seed: number;
  }> = [];
  for (const cell of matrix.cells) {
    if (cellFilter && !cellFilter.has(cell.id)) continue;
    for (const seed of seeds) {
      tasks.push({ cell, seed });
    }
  }
  const selectedTasks = limit != null && limit > 0 ? tasks.slice(0, limit) : tasks;
  const requests: BenchmarkRequestResult[] = [];

  try {
    for (let idx = 0; idx < selectedTasks.length; idx += 1) {
      const { cell, seed } = selectedTasks[idx]!;
      const cellDir = path.join(scratch, `cell-${idx}-${cell.id}-${seed}`);
      const cellDb = path.join(cellDir, "catalog.sqlite");
      const cellOut = path.join(cellDir, "output");
      await mkdir(cellDir, { recursive: true });
      if (path.resolve(cellDb) === liveDbAbs) {
        throw new Error("Scratch database path equals live database path");
      }

      // Copy the clean base snapshot into the isolated per-cell DB.
      const baseRt = createCatalogRuntime(
        buildIsolatedConfig({
          databasePath: baseBackupPath,
          libraryRoots: liveConfig.libraryRoots,
          outputRoot: cellOut,
        }),
        undefined,
        { passive: true },
      );
      try {
        await baseRt.db.backup(cellDb);
      } finally {
        await baseRt.close();
      }

      const cellConfig = buildIsolatedConfig({
        databasePath: cellDb,
        libraryRoots: liveConfig.libraryRoots,
        outputRoot: cellOut,
        logLevel: "error",
        analysis: { defaultEngine: "dnb-crate-dsp", keyAnalysis: "off" },
      });
      const runtime = createCatalogRuntime(cellConfig);
      try {
        // Clear copied jobs, history, feedback, and recipes so benchmark runs
        // are clean cold-history evaluations of the current policy.
        runtime.db.exec(`
          DELETE FROM render_jobs;
          DELETE FROM analysis_jobs;
          DELETE FROM mix_workflows;
          DELETE FROM transition_feedback;
          DELETE FROM hour_feedback;
          DELETE FROM approved_recipes;
          DELETE FROM set_plans;
        `);
        const allowed = selectPoolTrackIds(runtime, splitTrackIds, cell.pool, seed);
        // Restrict pool inside scratch DB via rating = 1 + brief minRating = 2 (W1.3).
        const stmt = runtime.db.prepare(`UPDATE tracks SET rating = 1 WHERE id = ?`);
        const restrict = runtime.db.transaction((ids: string[]) => {
          for (const id of ids) stmt.run(id);
        });
        const outOfPool = runtime.repository
          .listAll()
          .map((t) => t.id)
          .filter((id) => !allowed.has(id));
        restrict(outOfPool);

        const arc = matrix.arcs[cell.arc];
        const brief: CreateSetPlanInput = {
          name: `bench-${cell.id}-s${seed}`,
          targetDurationMinutes: cell.durationMinutes,
          seed,
          minRating: 2,
          qualityPolicy: "strict",
          variety: { referencePlanIds: [], history: "off" },
          ...(cell.mood ? { preferredMoods: [cell.mood] } : {}),
          ...(arc ? { requestedArc: arc } : {}),
        };

        const res = await runWorkflowRequest({
          runtime,
          outputRoot: cellOut,
          cellId: cell.id,
          seed,
          mood: cell.mood,
          arcName: cell.arc,
          brief,
          requestToken: `${runId}:${cell.id}:${seed}`,
          poolSize: allowed.size,
          keepAudio,
          verifyDeterminism: idx === 0,
        });
        requests.push(res);
        console.error(
          `[${idx + 1}/${selectedTasks.length}] ${cell.id} s${seed}: ${res.outcome} (${res.joins.length} joins, ${Math.round(res.timingsMs.total / 1000)}s)`,
        );
      } finally {
        await runtime.close();
        if (!keepAudio) {
          await rm(cellDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }

    const totalRuntimeMs = Date.now() - runStarted;
    const totals = computeTotals(requests, splitTrackIds.length, totalRuntimeMs);
    const report: BenchmarkReportV1 = {
      schemaVersion: 1,
      runId,
      createdAt: new Date().toISOString(),
      suite,
      mode: "warm",
      split,
      milestone,
      git,
      versions: currentVersionIdentities(),
      binaries: {
        ffmpegVersion: binaries?.ffmpegVersion ?? null,
        ffprobeVersion: binaries?.ffprobeVersion ?? null,
        rubberbandSha256: rbSha,
      },
      catalog: {
        snapshotSha256: holdout.manifestSha256,
        trackCount: totalCatalogTracks,
        poolTrackCount: splitTrackIds.length,
        analysisIdentityHash,
      },
      requests,
      totals,
    };
    const written = await writeBenchmarkReport(report);
    console.log(JSON.stringify({ reportPath: written, runId, totals }, null, 2));

    if (totals.invariantViolations > 0) {
      console.error(
        `FAIL (exit 3): ${totals.invariantViolations} invariant/determinism violation(s).`,
      );
      process.exit(3);
    }

    if (baselinePath && split === "tuning") {
      const baseline = await readBenchmarkReport(baselinePath);
      console.error(`\n${formatBenchmarkComparison(baseline, report)}\n`);
      const regressions: string[] = [];
      if (
        baseline.totals.verifiedMixRate - totals.verifiedMixRate >
        matrix.tolerances.maxVerifiedRateDrop
      ) {
        regressions.push(
          `verifiedMixRate dropped from ${baseline.totals.verifiedMixRate} to ${totals.verifiedMixRate}`,
        );
      }
      if (
        totals.interventionRate - baseline.totals.interventionRate >
        matrix.tolerances.maxInterventionRateIncrease
      ) {
        regressions.push(
          `interventionRate rose from ${baseline.totals.interventionRate} to ${totals.interventionRate}`,
        );
      }
      if (baseline.totals.poolCoverage - totals.poolCoverage > matrix.tolerances.maxCoverageDrop) {
        regressions.push(
          `poolCoverage dropped from ${baseline.totals.poolCoverage} to ${totals.poolCoverage}`,
        );
      }
      const runtimeLimit = Math.max(
        baseline.totals.p95RequestRuntimeMs * matrix.tolerances.maxP95RuntimeMultiplier,
        baseline.totals.p95RequestRuntimeMs + matrix.tolerances.maxP95RuntimeGraceMs,
      );
      if (baseline.totals.p95RequestRuntimeMs > 0 && totals.p95RequestRuntimeMs > runtimeLimit) {
        regressions.push(
          `p95RequestRuntimeMs ${Math.round(totals.p95RequestRuntimeMs)} exceeded limit ${Math.round(runtimeLimit)}`,
        );
      }
      if (regressions.length > 0) {
        console.error(
          `FAIL (exit 4): benchmark regressions detected:\n- ${regressions.join("\n- ")}`,
        );
        process.exit(4);
      }
    }
  } finally {
    if (!keepAudio) {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

// Also support Node 24.0–24.1, before import.meta.main was added.
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) await main();
