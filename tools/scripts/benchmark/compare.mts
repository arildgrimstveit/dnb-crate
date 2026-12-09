/**
 * W1.2: compare two benchmark reports and print headline deltas.
 *
 * Usage:
 *   tsx tools/scripts/benchmark/compare.mts <baselineReport.json> <candidateReport.json>
 */
import { readBenchmarkReport, type BenchmarkReportV1 } from "./report.mts";

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function deltaPct(after: number, before: number): string {
  const d = (after - before) * 100;
  return `${d >= 0 ? "+" : ""}${d.toFixed(1)} pp`;
}

function deltaNum(after: number | null, before: number | null, unit = ""): string {
  if (after == null || before == null) return "n/a";
  const d = after - before;
  return `${d >= 0 ? "+" : ""}${d.toFixed(2)}${unit}`;
}

export function formatBenchmarkComparison(a: BenchmarkReportV1, b: BenchmarkReportV1): string {
  const lines: string[] = [];
  lines.push(`Baseline : ${a.runId} (${a.git.shortSha}${a.git.dirty ? "-dirty" : ""}, ${a.split})`);
  lines.push(`Candidate: ${b.runId} (${b.git.shortSha}${b.git.dirty ? "-dirty" : ""}, ${b.split})`);
  lines.push("");
  const ta = a.totals;
  const tb = b.totals;
  lines.push(
    `verifiedMixRate       : ${pct(ta.verifiedMixRate)} -> ${pct(tb.verifiedMixRate)} (${deltaPct(tb.verifiedMixRate, ta.verifiedMixRate)}) [${ta.verifiedCount}/${ta.requestsAttempted} -> ${tb.verifiedCount}/${tb.requestsAttempted}]`,
  );
  lines.push(
    `interventionRate      : ${pct(ta.interventionRate)} -> ${pct(tb.interventionRate)} (${deltaPct(tb.interventionRate, ta.interventionRate)}) [${ta.interventionJoins}/${ta.joinsTotal} -> ${tb.interventionJoins}/${tb.joinsTotal}]`,
  );
  lines.push(
    `worstAbsLevelStepLu   : ${ta.worstAbsLevelStepLu ?? "n/a"} -> ${tb.worstAbsLevelStepLu ?? "n/a"} (${deltaNum(tb.worstAbsLevelStepLu, ta.worstAbsLevelStepLu, " LU")})`,
  );
  lines.push(
    `level (pass/rev/fail/u): ${ta.levelPassJoins}/${ta.levelReviewJoins}/${ta.levelFailJoins}/${ta.levelUnmeasuredJoins} -> ${tb.levelPassJoins}/${tb.levelReviewJoins}/${tb.levelFailJoins}/${tb.levelUnmeasuredJoins}`,
  );
  lines.push(
    `probe (pass/rev/fail/u): ${ta.probePassJoins}/${ta.probeReviewJoins}/${ta.probeFailJoins}/${ta.probeUnmeasuredJoins} -> ${tb.probePassJoins}/${tb.probeReviewJoins}/${tb.probeFailJoins}/${tb.probeUnmeasuredJoins}`,
  );
  lines.push(
    `poolCoverage          : ${pct(ta.poolCoverage)} -> ${pct(tb.poolCoverage)} (${deltaPct(tb.poolCoverage, ta.poolCoverage)})`,
  );
  lines.push(
    `distinct tracks/artist: ${ta.distinctTracksUsed}/${ta.distinctArtistsUsed} -> ${tb.distinctTracksUsed}/${tb.distinctArtistsUsed} (repeated pairs ${ta.repeatedPairs} -> ${tb.repeatedPairs})`,
  );
  lines.push(
    `p95RequestRuntimeMs   : ${Math.round(ta.p95RequestRuntimeMs)} -> ${Math.round(tb.p95RequestRuntimeMs)} ms (${deltaNum(tb.p95RequestRuntimeMs - ta.p95RequestRuntimeMs, 0, " ms")})`,
  );
  lines.push(`invariantViolations   : ${ta.invariantViolations} -> ${tb.invariantViolations}`);
  return lines.join("\n");
}

if (
  import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` ||
  process.argv[1]?.endsWith("compare.mts")
) {
  const [pathA, pathB] = process.argv.slice(2);
  if (!pathA || !pathB) {
    console.error("Usage: tsx tools/scripts/benchmark/compare.mts <runA.json> <runB.json>");
    process.exit(2);
  }
  const [a, b] = await Promise.all([readBenchmarkReport(pathA), readBenchmarkReport(pathB)]);
  console.log(formatBenchmarkComparison(a, b));
}
