import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  buildDnbFixtureWav,
  createCatalogRuntime,
  formatFinalMixReportText,
} from "@dnb-crate/catalog";
import { appConfigSchema, type AppConfig, type Logger } from "@dnb-crate/domain";

import { option, printJson } from "../args.ts";

const DEMO_KEYS = ["Am", "Dm", "Em", "Am", "Dm", "Em", "Am", "Dm"] as const;

/**
 * W4.6: `demo:create` — generates 8 synthetic 174 BPM DnB tracks into
 * `<outputRoot>/demo/crate`, uses an isolated catalog at
 * `<outputRoot>/demo/demo.sqlite` (never touching the user's database),
 * stamps generator-known manual keys so KeyFinder stays optional, and runs a
 * 10-minute strict workflow end-to-end.
 */
export async function runDemoCreate(
  args: string[],
  baseConfig: AppConfig,
  logger?: Logger,
): Promise<void> {
  const started = Date.now();
  const demoRoot = path.resolve(baseConfig.outputRoot, "demo");
  const crateDir = path.join(demoRoot, "crate");
  const demoDb = path.join(demoRoot, "demo.sqlite");
  const demoOutput = path.join(demoRoot, "output");
  await mkdir(crateDir, { recursive: true });
  await mkdir(demoOutput, { recursive: true });

  const durationMin = Number(option(args, "--duration-min") ?? 10);
  const seed = Number(option(args, "--seed") ?? 1);
  const trackCount = 8;

  process.stderr.write(`Generating ${trackCount} synthetic 174 BPM tracks into ${crateDir}...\n`);
  for (let i = 0; i < trackCount; i += 1) {
    const file = path.join(crateDir, `demo-0${i + 1}.wav`);
    const wav = buildDnbFixtureWav(i, 120);
    await writeFile(file, wav);
  }

  const demoConfig = appConfigSchema.parse({
    databasePath: demoDb,
    libraryRoots: [crateDir],
    outputRoot: demoOutput,
    logLevel: baseConfig.logLevel,
    supportedExtensions: [".wav"],
    ...(baseConfig.ffmpegPath ? { ffmpegPath: baseConfig.ffmpegPath } : {}),
    ...(baseConfig.ffprobePath ? { ffprobePath: baseConfig.ffprobePath } : {}),
    ...(baseConfig.rubberbandPath ? { rubberbandPath: baseConfig.rubberbandPath } : {}),
    analysis: { defaultEngine: "dnb-crate-dsp", keyAnalysis: "off" },
  });

  const runtime = createCatalogRuntime(demoConfig, logger);
  try {
    await runtime.service.scanLibrary();
    const tracks = runtime.repository
      .listAll()
      .sort((a, b) => a.filePath.localeCompare(b.filePath));
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i]!;
      runtime.service.updateTrackMetadata(track.id, {
        musicalKey: DEMO_KEYS[i % DEMO_KEYS.length]!,
      });
    }

    const row = runtime.workflows.start({
      brief: {
        name: "Demo mix",
        targetDurationMinutes: durationMin,
        seed,
        qualityPolicy: "strict",
      },
      requestToken: `demo-${Date.now()}-${seed}`,
    });
    process.stderr.write(`Demo workflow ${row.id} started (${durationMin} min strict)...\n`);
    const finished = await runtime.workflows.wait(row.id);
    const elapsedSec = Number(((Date.now() - started) / 1000).toFixed(1));
    if (finished.result?.report) {
      process.stderr.write(`\n${formatFinalMixReportText(finished.result.report)}\n`);
    }
    process.stderr.write(`Elapsed  : ${elapsedSec} s\n`);

    const ok = finished.status === "succeeded" && finished.result?.verified === true;
    printJson({
      ok,
      data: {
        demoRoot,
        elapsedSec,
        workflow: finished,
      },
    });
    if (!ok) {
      process.exitCode = 1;
    }
  } finally {
    await runtime.close();
  }
}
