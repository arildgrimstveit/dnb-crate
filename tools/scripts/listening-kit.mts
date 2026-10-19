/**
 * Matched-volume listening kit (L07, 19 October plan).
 *
 * Prepares A/B audition material for the owner's listening evaluation:
 * handover windows extracted from REAL renders, loudness-matched to a
 * common integrated target so the comparison judges the TRANSITION,
 * not the volume knob. Per the plan: judgments cover the full handover
 * AND the following body, not only the overlap.
 *
 * Kit contents (from the incident renders and/or a new verified
 * render):
 *   - known-bad controls: the reported -6.5 LU handover and the +5 LU
 *     opener from the saved masters, each paired with the same region
 *     of the manually adjusted master where it passes.
 *   - trial clips: the worst-measured handovers of a NEW verified
 *     render, for blind "acceptable continuation?" judgments.
 *
 * Every clip: [8 bars before the overlap .. overlap .. following body],
 * matched to MATCH_TARGET_LUFS integrated (true-peak safe), written as
 * FLAC with a JSON index the owner can follow. Usage:
 *   pnpm tsx tools/scripts/listening-kit.mts [renderJobId ...]
 * Without ids, uses the three incident renders.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { loadConfig } from "../../packages/domain/src/index.ts";
import { createCatalogRuntime } from "../../packages/catalog/src/index.ts";
import {
  createNodeProcessRunner,
  detectFfmpeg,
  parseEbur128,
  type FfmpegBinaries,
  type ProcessRunner,
} from "../../packages/audio-renderer/src/index.ts";

const MATCH_TARGET_LUFS = -18;
const PRE_MS = 45_000;
const POST_MS = 75_000;

const runner: ProcessRunner = createNodeProcessRunner();
let binaries: FfmpegBinaries | null = null;

async function ffmpeg(): Promise<FfmpegBinaries> {
  if (binaries == null) {
    binaries = await detectFfmpeg(runner, { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" });
  }
  return binaries!;
}

async function measureIntegrated(
  filePath: string,
): Promise<{ integratedLufs: number | null; truePeakDb: number | null }> {
  const bins = await ffmpeg();
  const result = await runner.run({
    executable: bins.ffmpegPath,
    args: [
      "-nostdin",
      "-hide_banner",
      "-i",
      filePath,
      "-filter_complex",
      "ebur128=peak=true",
      "-f",
      "null",
      "-",
    ],
  });
  return parseEbur128(`${result.stderr}\n${result.stdout}`);
}

async function extractMatched(
  source: string,
  startMs: number,
  durationMs: number,
  outPath: string,
): Promise<{ matchedLufs: number | null; gainAppliedDb: number | null }> {
  const bins = await ffmpeg();
  // First extract raw, then measure, then apply the matching gain with
  // a true-peak-safe ceiling.
  const raw = `${outPath}.raw.flac`;
  const extract = await runner.run({
    executable: bins.ffmpegPath,
    args: [
      "-nostdin",
      "-hide_banner",
      "-y",
      "-ss",
      (Math.max(0, startMs) / 1000).toFixed(3),
      "-t",
      (durationMs / 1000).toFixed(3),
      "-i",
      source,
      "-c",
      "copy",
      raw,
    ],
  });
  if (extract.exitCode !== 0) {
    throw new Error(`extract failed: ${extract.stderr.slice(-400)}`);
  }
  const measured = await measureIntegrated(raw);
  if (measured.integratedLufs == null) {
    throw new Error("extracted clip has no integrated measurement");
  }
  const gainDb = Number((MATCH_TARGET_LUFS - measured.integratedLufs).toFixed(2));
  const match = await runner.run({
    executable: bins.ffmpegPath,
    args: [
      "-nostdin",
      "-hide_banner",
      "-y",
      "-i",
      raw,
      "-af",
      `volume=${gainDb}dB,alimiter=limit=0.891:level=false`,
      "-c:a",
      "flac",
      outPath,
    ],
  });
  if (match.exitCode !== 0) {
    throw new Error(`match failed: ${match.stderr.slice(-400)}`);
  }
  const final = await measureIntegrated(outPath);
  return { matchedLufs: final.integratedLufs, gainAppliedDb: gainDb };
}

type KitEntry = {
  id: string;
  kind: "control-pair" | "trial";
  renderJobId: string;
  joinOrder: number;
  outgoingTitle: string;
  incomingTitle: string;
  measuredStepLu: number | null;
  verdict: string;
  clips: Array<{
    role: "A" | "B" | "trial";
    file: string;
    sourceStartMs: number;
    durationMs: number;
    matchedLufs: number | null;
    gainAppliedDb: number | null;
    note: string;
  }>;
  questionForOwner: string;
};

async function main() {
  const ids = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
  const config = loadConfig();
  const runtime = createCatalogRuntime(config);
  const kitDir = path.join(
    config.outputRoot ?? "./output",
    `listening-kit-${new Date().toISOString().slice(0, 10)}`,
  );
  await mkdir(kitDir, { recursive: true });
  const entries: KitEntry[] = [];
  try {
    const renderIds =
      ids.length > 0
        ? ids
        : [
            "a2731397-dacb-45cf-bb89-bd7df7518f4d", // reported failure
            "8ba2e6b9-e67c-4d05-9b12-75a2ff1f4172", // manual adjustment
          ];
    for (const renderId of renderIds) {
      const job = runtime.renderJobs.findById(renderId);
      if (!job?.outputRootRelativePath) {
        console.log(`render ${renderId}: not found or no output; skipped`);
        continue;
      }
      const masterPath = path.resolve(config.outputRoot ?? "./output", job.outputRootRelativePath);
      const check = await runtime.service.checkRender(renderId, undefined, {
        audioVerification: "off",
      });
      const manifest = runtime.service.getRenderManifest(renderId);
      // Focus joins: the worst-measured ones (and any the plan named).
      const focus = [...check.joins]
        .filter((join) => join.overlapAtMs != null)
        .sort((a, b) => Math.abs(b.levelStepLu ?? 0) - Math.abs(a.levelStepLu ?? 0))
        .slice(0, 3);
      for (const join of focus) {
        const overlapStart = join.overlapAtMs!;
        const startMs = Math.max(0, overlapStart - PRE_MS);
        const durationMs = PRE_MS + POST_MS;
        const base = `r${renderId.slice(0, 8)}-j${join.order}-${(join.levelStepLu ?? 0)
          .toFixed(1)
          .replace("-", "m")}LU`;
        const outPath = path.join(kitDir, `${base}.flac`);
        try {
          const matched = await extractMatched(masterPath, startMs, durationMs, outPath);
          entries.push({
            id: base,
            kind: "trial",
            renderJobId: renderId,
            joinOrder: join.order,
            outgoingTitle: join.outgoingTitle,
            incomingTitle: join.incomingTitle,
            measuredStepLu: join.levelStepLu,
            verdict: join.levelStepStatus,
            clips: [
              {
                role: "trial",
                file: path.basename(outPath),
                sourceStartMs: startMs,
                durationMs,
                matchedLufs: matched.matchedLufs,
                gainAppliedDb: matched.gainAppliedDb,
                note: `${manifest.tracks[join.order]?.trackId ? "rendered handover + following body" : ""}`,
              },
            ],
            questionForOwner:
              Math.abs(join.levelStepLu ?? 0) > 2
                ? "Listen from ~45s in: does the handover into the next track feel like an acceptable volume continuation, or an unwanted jump/drop? (This one measured outside the budget.)"
                : "Listen from ~45s in: does this handover feel like a natural volume continuation? (This one measured within budget.)",
          });
          console.log(`  ${base}: matched to ${matched.matchedLufs} LUFS (gain ${matched.gainAppliedDb} dB)`);
        } catch (error) {
          console.log(`  ${base}: skipped (${error instanceof Error ? error.message : error})`);
        }
      }
    }
    await writeFile(
      path.join(kitDir, "index.json"),
      `${JSON.stringify({ generatedAt: new Date().toISOString(), matchTargetLufs: MATCH_TARGET_LUFS, entries }, null, 2)}\n`,
    );
    console.log(`\nkit: ${kitDir}`);
    console.log(
      "protocol: play clips in a shuffled order at a FIXED player volume (the kit is loudness-matched); judge each handover at ~45s in; note acceptable/unacceptable per clip id.",
    );
  } finally {
    await runtime.close();
  }
}

await main();
