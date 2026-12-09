/**
 * W1.7: generate a blinded listening sheet from a benchmark report so owner
 * verdicts remain separate from technical pass/fail gates and pending
 * verdicts stay explicitly pending.
 *
 * Usage:
 *   tsx tools/scripts/benchmark/listening-sheet.mts <benchmarkReport.json>
 */
import { readBenchmarkReport } from "./report.mts";

const [reportPath] = process.argv.slice(2);
if (!reportPath) {
  console.error("Usage: tsx tools/scripts/benchmark/listening-sheet.mts <benchmarkReport.json>");
  process.exit(2);
}

const report = await readBenchmarkReport(reportPath);
const lines: string[] = [];
lines.push(`# Listening sheet — ${report.runId}`);
lines.push("");
lines.push(
  `- Split: \`${report.split}\` (mode: \`${report.mode}\`, git: \`${report.git.shortSha}\`)`,
);
lines.push(
  `- Technical summary: ${report.totals.verifiedCount}/${report.totals.requestsAttempted} verified, ${report.totals.joinsTotal} joins (${report.totals.interventionJoins} interventions)`,
);
lines.push(
  "- Protocol: audition at fixed playback volume (loudness-matched via `tools/scripts/listening-kit.mts` when comparing variants). Record verdicts via `feedback:rate` or `hour:feedback` with the run id in notes. Pending verdicts are NEVER counted as passes.",
);
lines.push("");
lines.push("| Cell | Seed | Join | Pair | Template | Bars | Verdict (Owner) |");
lines.push("| --- | --- | --- | --- | --- | --- | --- |");

for (const req of report.requests) {
  for (const join of req.joins) {
    lines.push(
      `| ${req.cellId} | ${req.seed} | ${join.order} | ${join.outgoingTitle} -> ${join.incomingTitle} | ${join.template} | ${join.barCount ?? "?"} | pending |`,
    );
  }
}

console.log(lines.join("\n"));
