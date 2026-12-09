import { access, mkdir, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

import { createCatalogRuntime, isPathInsideAnyRoot, isPathInsideRoot } from "@dnb-crate/catalog";
import { DomainError, appConfigSchema, type Logger } from "@dnb-crate/domain";

import { flag, option, options, printJson } from "../args.ts";

export type ConfigInitResult = {
  configPath: string;
  libraryRoots: string[];
  outputRoot: string;
  databasePath: string;
  preflight: {
    ready: boolean;
    dependencies: Record<string, string | null>;
    issues: Array<{ code: string; severity: string; message: string; nextAction: string }>;
  };
  nextCommand: string;
};

/**
 * W4.1: `config:init` — safe initializer run BEFORE `loadConfig()`.
 * Validates library directories exist, guarantees output/database stay
 * outside every library root, refuses to overwrite an existing config without
 * `--force`, creates data/output folders, writes config, and runs preflight.
 */
export async function runConfigInit(args: string[], logger?: Logger): Promise<ConfigInitResult> {
  const rawLibraries = options(args, "--library");
  if (rawLibraries.length === 0) {
    throw new DomainError(
      "CONFIG_INVALID",
      "config:init requires at least one --library <dir> flag.",
    );
  }
  const libraryRoots = rawLibraries.map((dir) => path.resolve(dir));
  for (const root of libraryRoots) {
    let info;
    try {
      info = await stat(root);
    } catch {
      throw new DomainError(
        "CONFIG_INVALID",
        `Library folder does not exist or cannot be read: ${root}. Create or choose an existing audio folder.`,
      );
    }
    if (!info.isDirectory()) {
      throw new DomainError(
        "CONFIG_INVALID",
        `Library path is not a directory: ${root}. Pass a folder containing audio files.`,
      );
    }
  }

  const outputRoot = path.resolve(option(args, "--output") ?? "./output");
  const databasePath = path.resolve(option(args, "--database") ?? "./data/dnb-crate.sqlite");
  const targetConfigPath = path.resolve(
    option(args, "--config") ?? process.env.DNB_CRATE_CONFIG ?? "./dnb-crate.config.json",
  );
  const force = flag(args, "--force");

  if (
    isPathInsideAnyRoot(outputRoot, libraryRoots) ||
    libraryRoots.some((root) => isPathInsideRoot(root, outputRoot))
  ) {
    throw new DomainError(
      "CONFIG_INVALID",
      "outputRoot must be strictly separate from libraryRoots (neither inside the other).",
    );
  }
  if (isPathInsideAnyRoot(databasePath, libraryRoots)) {
    throw new DomainError(
      "CONFIG_INVALID",
      "databasePath must be outside libraryRoots so catalog files are never mixed into your music folder.",
    );
  }

  if (!force) {
    let exists = false;
    try {
      await access(targetConfigPath, constants.F_OK);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      throw new DomainError(
        "CONFIG_INVALID",
        `Config file already exists at ${targetConfigPath}. Pass --force to overwrite it.`,
      );
    }
  }

  const ffmpegPath = option(args, "--ffmpeg");
  const ffprobePath = option(args, "--ffprobe");
  const rubberbandPath = option(args, "--rubberband");
  const keyfinderPath = option(args, "--keyfinder");

  const configObj = {
    libraryRoots,
    outputRoot,
    databasePath,
    ...(ffmpegPath ? { ffmpegPath } : {}),
    ...(ffprobePath ? { ffprobePath } : {}),
    ...(rubberbandPath ? { rubberbandPath } : {}),
    ...(keyfinderPath ? { keyfinderPath } : {}),
  };
  const validated = appConfigSchema.parse(configObj);

  await mkdir(outputRoot, { recursive: true });
  await mkdir(path.dirname(databasePath), { recursive: true });
  await mkdir(path.dirname(targetConfigPath), { recursive: true });
  await writeFile(targetConfigPath, `${JSON.stringify(configObj, null, 2)}\n`);

  const runtime = createCatalogRuntime(validated, logger, { passive: true });
  let preflight: ConfigInitResult["preflight"];
  try {
    const check = await runtime.workflows.preflight.check();
    preflight = {
      ready: check.ready,
      dependencies: check.dependencies,
      issues: check.issues.map((item) => ({
        code: item.code,
        severity: item.severity,
        message: item.message,
        nextAction: item.nextAction,
      })),
    };
  } finally {
    await runtime.close();
  }

  const result: ConfigInitResult = {
    configPath: targetConfigPath,
    libraryRoots,
    outputRoot,
    databasePath,
    preflight,
    nextCommand: 'pnpm cli mix:create --name "First mix" --duration-min 15 --wait',
  };
  printJson({ ok: true, data: result });
  return result;
}
