import { describe, expect, it } from "vitest";
import type { RenderManifestV1 } from "@dnb-crate/domain";

import { buildFinalMixReport, formatFinalMixReportText } from "../src/render/mix-report.ts";
import type { RenderCheckResult } from "../src/render/coordinator.ts";

describe("W3.4 final mix report", () => {
  it("summarizes tracklist, checks, repairs and honest limitations consistently with the manifest", () => {
    const manifest = {
      outputDurationMs: 360_000,
      limiterApplied: false,
      tracks: [
        { trackId: "t1", timelineStartMs: 0, predictedLoudness: { policyVersion: 1 } },
        { trackId: "t2", timelineStartMs: 170_000, predictedLoudness: null },
      ],
    } as unknown as RenderManifestV1;
    const check = {
      ok: true,
      durationMs: 360_000,
      measurementPolicy: "output-curve-v1",
      joins: [
        {
          order: 0,
          levelStepStatus: "pass",
          audioStatus: "unmeasured",
        },
      ],
      audioVerification: {
        mode: "fast",
        scope: "source-decks",
        probedJoins: [],
        attemptedJoins: [0],
        measuredJoins: [],
      },
    } as unknown as RenderCheckResult;

    const report = buildFinalMixReport({
      plan: null,
      manifest,
      check,
      tracksById: new Map([
        ["t1", { artist: "Artist A", title: "Opener" }],
        ["t2", { artist: "Artist B", title: "Closer" }],
      ]),
      master: "renders/job-1.flac",
      listen: "renders/my-mix.flac",
      repairRemedies: ["STORED_GRID_RESIDUAL:cand:0:16:120000"],
    });

    expect(report.checks.hardGatesPassed).toBe(true);
    expect(report.tracklist).toEqual([
      { order: 0, artist: "Artist A", title: "Opener", startMs: 0, endMs: 170_000 },
      { order: 1, artist: "Artist B", title: "Closer", startMs: 170_000, endMs: 360_000 },
    ]);
    expect(report.checks.sourceDeckProbe.unmeasured).toBe(1);
    expect(
      report.limitations.some((l) => l.includes("not measured by the source-deck probe")),
    ).toBe(true);
    expect(report.repairs.totalAttempts).toBe(1);

    const text = formatFinalMixReportText(report);
    expect(text).toContain("Verified : YES");
    expect(text).toContain("Listen   : renders/my-mix.flac");
    expect(text).toContain("00:00  Artist A — Opener");
    expect(text).toContain("02:50  Artist B — Closer");
  });
});
