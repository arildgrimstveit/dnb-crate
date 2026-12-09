import type { RenderManifestV1, SetPlanV1 } from "@dnb-crate/domain";

import type { RenderCheckResult } from "./coordinator.ts";

export type FinalMixReport = {
  master: string | null;
  listen: string | null;
  tracklist: Array<{
    order: number;
    artist: string;
    title: string;
    startMs: number;
    endMs: number;
  }>;
  checks: {
    hardGatesPassed: boolean;
    measurementPolicy: string;
    loudness: { pass: number; review: number; fail: number; unmeasured: number };
    sourceDeckProbe: {
      mode: "off" | "fast" | "full";
      pass: number;
      review: number;
      fail: number;
      unmeasured: number;
    };
  };
  limitations: string[];
  repairs: {
    totalAttempts: number;
    remedies: string[];
  };
};

/**
 * W3.4: build a truthful final mix report from the rendered manifest, check
 * result, and repair history. Never claims a check that did not run.
 */
export function buildFinalMixReport(input: {
  plan: SetPlanV1 | null;
  manifest: RenderManifestV1 | null;
  check: RenderCheckResult;
  tracksById: Map<string, { artist: string | null; title: string }>;
  master: string | null;
  listen: string | null;
  repairRemedies: string[];
}): FinalMixReport {
  const manifestTracks = input.manifest?.tracks ?? [];
  const totalDurationMs = input.manifest?.outputDurationMs ?? input.check.durationMs;
  const tracklist = manifestTracks.map((mt, idx) => {
    const meta = input.tracksById.get(mt.trackId);
    const nextStart = manifestTracks[idx + 1]?.timelineStartMs ?? totalDurationMs;
    return {
      order: idx,
      artist: meta?.artist ?? "Unknown Artist",
      title: meta?.title ?? mt.trackId,
      startMs: Math.round(mt.timelineStartMs),
      endMs: Math.round(nextStart),
    };
  });

  const loudness = {
    pass: input.check.joins.filter((j) => j.levelStepStatus === "pass").length,
    review: input.check.joins.filter((j) => j.levelStepStatus === "review").length,
    fail: input.check.joins.filter((j) => j.levelStepStatus === "fail").length,
    unmeasured: input.check.joins.filter((j) => j.levelStepStatus === "unmeasured").length,
  };
  const sourceDeckProbe = {
    mode: input.check.audioVerification.mode,
    pass: input.check.joins.filter((j) => j.audioStatus === "pass").length,
    review: input.check.joins.filter((j) => j.audioStatus === "review").length,
    fail: input.check.joins.filter((j) => j.audioStatus === "fail").length,
    unmeasured: input.check.joins.filter((j) => j.audioStatus === "unmeasured").length,
  };

  const limitations: string[] = [];
  if (sourceDeckProbe.mode === "off") {
    limitations.push("Source-deck timing probe did not run (--audio off).");
  } else if (sourceDeckProbe.unmeasured > 0) {
    limitations.push(
      `${sourceDeckProbe.unmeasured} join(s) not measured by the source-deck probe (advisory).`,
    );
  }
  if (sourceDeckProbe.review > 0) {
    limitations.push(
      `${sourceDeckProbe.review} join(s) carried advisory source-deck probe review notes.`,
    );
  }
  const missingPredictions = manifestTracks
    .slice(0, -1)
    .filter((mt) => mt.predictedLoudness == null).length;
  if (missingPredictions > 0) {
    limitations.push(
      `${missingPredictions} join(s) had no frozen pre-render loudness profile (integrated fallback or unbackfilled track).`,
    );
  }
  if (input.manifest?.limiterApplied) {
    limitations.push("Master safety limiter engaged to enforce true-peak ceiling.");
  }
  if (!input.listen) {
    limitations.push("Friendly 16-bit listen copy was withheld because verification did not pass.");
  }

  return {
    master: input.master,
    listen: input.listen,
    tracklist,
    checks: {
      hardGatesPassed: input.check.ok,
      measurementPolicy: input.check.measurementPolicy,
      loudness,
      sourceDeckProbe,
    },
    limitations,
    repairs: {
      totalAttempts: input.repairRemedies.length,
      remedies: input.repairRemedies,
    },
  };
}

function fmtTime(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${String(min).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

/** Concise human-readable stderr summary for `mix:create --wait` (W3.4). */
export function formatFinalMixReportText(report: FinalMixReport): string {
  const lines: string[] = [];
  lines.push(
    `Verified : ${report.checks.hardGatesPassed ? "YES" : "NO"} (${report.checks.measurementPolicy})`,
  );
  if (report.listen) lines.push(`Listen   : ${report.listen}`);
  if (report.master) lines.push(`Master   : ${report.master}`);
  lines.push(
    `Checks   : loudness ${report.checks.loudness.pass} pass / ${report.checks.loudness.review} review / ${report.checks.loudness.fail} fail / ${report.checks.loudness.unmeasured} unmeasured; probe (${report.checks.sourceDeckProbe.mode}) ${report.checks.sourceDeckProbe.pass} pass / ${report.checks.sourceDeckProbe.review} review / ${report.checks.sourceDeckProbe.unmeasured} unmeasured`,
  );
  if (report.repairs.totalAttempts > 0) {
    lines.push(
      `Repairs  : ${report.repairs.totalAttempts} automatic attempt(s) (${report.repairs.remedies.join(", ")})`,
    );
  }
  if (report.tracklist.length > 0) {
    lines.push("Tracklist:");
    for (const row of report.tracklist) {
      lines.push(`  ${fmtTime(row.startMs)}  ${row.artist} — ${row.title}`);
    }
  }
  if (report.limitations.length > 0) {
    lines.push("Limitations:");
    for (const note of report.limitations) {
      lines.push(`  - ${note}`);
    }
  }
  return lines.join("\n");
}
