import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { REPORT_ROOT } from "../lib/report-output.mts";

import {
  APP_VERSION,
  AUDIO_ENGINE_ID,
  DSP_ANALYZER_VERSION,
  JOIN_RESOLUTION_POLICY_VERSION,
  LOUDNESS_MEASUREMENT_POLICY_ID,
  RENDERER_VERSION,
} from "../../../packages/domain/src/index.ts";

export type BenchmarkJoinRecord = {
  order: number;
  outgoingTitle: string;
  incomingTitle: string;
  template: string;
  barCount: number | null;
  storedGridResidualMs: number | null;
  predictedResidualMs?: number | null;
  plannedLevelStepLu: number | null;
  measuredLevelStepLu: number | null;
  levelStepStatus: "pass" | "review" | "fail" | "unmeasured";
  predictedEndpointStepLu: number | null;
  predictedMinusMeasuredLu: number | null;
  overlapExcursionLu: number | null;
  bodyStepLu: number | null;
  fallbackReason: string | null;
  probeStatus: "pass" | "review" | "fail" | "unmeasured";
  probeReason: string | null;
  intervention: boolean;
};

export type BenchmarkRequestResult = {
  cellId: string;
  seed: number;
  durationMinutes: number;
  mood: string | null;
  arc: string;
  poolSize: number;
  outcome: "verified" | "check-failed" | "plan-blocked" | "render-failed" | "infrastructure";
  workflowStatus: string;
  blockingCodes: string[];
  planFingerprint: string | null;
  fingerprintReproduced: boolean | null;
  plannedDurationMs: number | null;
  renderedDurationMs: number | null;
  plannedDurationErrorMs: number | null;
  renderedDurationErrorMs: number | null;
  trackCount: number;
  distinctTrackIds: string[];
  distinctArtistKeys: string[];
  pairKeys: string[];
  repairAttempts: number;
  joins: BenchmarkJoinRecord[];
  invariants: {
    contractGainMatchesEntry: boolean;
    everyUnmeasuredHasReason: boolean;
    violations: string[];
  };
  timingsMs: {
    total: number;
    plan: number | null;
    render: number | null;
    check: number | null;
  };
  diskBytes: {
    peakScratch: number;
    output: number;
  };
  planId: string | null;
  renderJobId: string | null;
  listenKept: boolean;
  commandsUsed?: number;
};

export type BenchmarkTotals = {
  requestsAttempted: number;
  verifiedCount: number;
  verifiedMixRate: number;
  outcomes: {
    verified: number;
    checkFailed: number;
    planBlocked: number;
    renderFailed: number;
    infrastructure: number;
  };
  joinsTotal: number;
  interventionJoins: number;
  interventionRate: number;
  levelPassJoins: number;
  levelReviewJoins: number;
  levelFailJoins: number;
  levelUnmeasuredJoins: number;
  worstAbsLevelStepLu: number | null;
  probePassJoins: number;
  probeReviewJoins: number;
  probeFailJoins: number;
  probeUnmeasuredJoins: number;
  distinctTracksUsed: number;
  distinctArtistsUsed: number;
  repeatedTracks: number;
  repeatedPairs: number;
  repeatedArtists: number;
  poolCoverage: number;
  medianPlannedDurationErrorMs: number | null;
  medianRenderedDurationErrorMs: number | null;
  totalRuntimeMs: number;
  p95RequestRuntimeMs: number;
  peakScratchBytes: number;
  totalOutputBytes: number;
  invariantViolations: number;
};

export type BenchmarkReportV1 = {
  schemaVersion: 1;
  runId: string;
  createdAt: string;
  suite: string;
  mode: "warm" | "cold";
  split: "tuning" | "holdout" | "cold";
  milestone: string | null;
  git: {
    sha: string;
    shortSha: string;
    dirty: boolean;
  };
  versions: {
    appVersion: string;
    dspAnalyzerVersion: string;
    audioEngineId: string;
    rendererVersion: string;
    joinResolutionPolicyVersion: number;
    loudnessMeasurementPolicyId: string;
  };
  binaries: {
    ffmpegVersion: string | null;
    ffprobeVersion: string | null;
    rubberbandSha256: string | null;
  };
  catalog: {
    snapshotSha256: string | null;
    trackCount: number;
    poolTrackCount: number;
    analysisIdentityHash: string | null;
  };
  requests: BenchmarkRequestResult[];
  totals: BenchmarkTotals;
};

export function assertBenchmarkReportV1(raw: unknown): BenchmarkReportV1 {
  if (raw == null || typeof raw !== "object") {
    throw new Error("Benchmark report must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error(`Unsupported benchmark report schemaVersion: ${String(obj.schemaVersion)}`);
  }
  if (typeof obj.runId !== "string" || obj.runId.length === 0) {
    throw new Error("Benchmark report requires non-empty runId");
  }
  if (typeof obj.suite !== "string" || obj.suite.length === 0) {
    throw new Error("Benchmark report requires non-empty suite");
  }
  if (!Array.isArray(obj.requests)) {
    throw new Error("Benchmark report requires requests array");
  }
  if (obj.totals == null || typeof obj.totals !== "object") {
    throw new Error("Benchmark report requires totals object");
  }
  return obj as BenchmarkReportV1;
}

export function readGitInfo(): { sha: string; shortSha: string; dirty: boolean } {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const shortSha = sha.slice(0, 7);
    const status = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim();
    return { sha, shortSha, dirty: status.length > 0 };
  } catch {
    return { sha: "unknown", shortSha: "unknown", dirty: true };
  }
}

export function currentVersionIdentities(): BenchmarkReportV1["versions"] {
  return {
    appVersion: APP_VERSION,
    dspAnalyzerVersion: DSP_ANALYZER_VERSION,
    audioEngineId: AUDIO_ENGINE_ID,
    rendererVersion: RENDERER_VERSION,
    joinResolutionPolicyVersion: JOIN_RESOLUTION_POLICY_VERSION,
    loudnessMeasurementPolicyId: LOUDNESS_MEASUREMENT_POLICY_ID,
  };
}

export function makeRunId(suite: string, shortSha: string): string {
  const compactIso = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const safeSuite = suite.replace(/[^a-zA-Z0-9_-]/g, "-");
  return `${compactIso}-${shortSha}-${safeSuite}`;
}

export function benchmarkReportPath(suite: string, runId: string): string {
  const safeSuite = suite.replace(/[^a-zA-Z0-9_-]/g, "-");
  return path.join(REPORT_ROOT, "benchmark", safeSuite, `${runId}.json`);
}

/** Validate and write a benchmark report; refuses to overwrite an existing run id. */
export async function writeBenchmarkReport(report: BenchmarkReportV1): Promise<string> {
  const parsed = assertBenchmarkReportV1(report);
  const outPath = benchmarkReportPath(parsed.suite, parsed.runId);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(parsed, null, 2)}\n`, { flag: "wx" });
  return outPath;
}

export async function readBenchmarkReport(filePath: string): Promise<BenchmarkReportV1> {
  const raw = await readFile(filePath, "utf8");
  return assertBenchmarkReportV1(JSON.parse(raw));
}
