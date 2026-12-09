import { appConfigSchema, type AppConfig } from "../../../packages/domain/src/index.ts";

export type IsolatedConfigInput = {
  databasePath: string;
  libraryRoots: string[];
  outputRoot: string;
  logLevel?: AppConfig["logLevel"];
  supportedExtensions?: string[];
  analysis?: AppConfig["analysis"];
  env?: NodeJS.ProcessEnv;
};

/**
 * W1.1: build a self-contained AppConfig for synthetic corpora and benchmark
 * runs WITHOUT reading `dnb-crate.config.json`. Only explicit paths and
 * optional binary environment overlays (`DNB_CRATE_FFMPEG_PATH`,
 * `DNB_CRATE_FFPROBE_PATH`, `DNB_CRATE_RUBBERBAND_PATH`,
 * `DNB_CRATE_KEYFINDER_PATH`) are consulted so CI and clean checkouts work
 * identically to developer machines.
 */
export function buildIsolatedConfig(input: IsolatedConfigInput): AppConfig {
  const env = input.env ?? process.env;
  const trim = (value: string | undefined): string | undefined => {
    const cleaned = value?.trim();
    return cleaned && cleaned.length > 0 ? cleaned : undefined;
  };
  const ffmpegPath = trim(env.DNB_CRATE_FFMPEG_PATH);
  const ffprobePath = trim(env.DNB_CRATE_FFPROBE_PATH);
  const rubberbandPath = trim(env.DNB_CRATE_RUBBERBAND_PATH);
  const keyfinderPath = trim(env.DNB_CRATE_KEYFINDER_PATH);
  return appConfigSchema.parse({
    databasePath: input.databasePath,
    libraryRoots: input.libraryRoots,
    outputRoot: input.outputRoot,
    logLevel: input.logLevel ?? "error",
    ...(input.supportedExtensions ? { supportedExtensions: input.supportedExtensions } : {}),
    ...(input.analysis ? { analysis: input.analysis } : {}),
    ...(ffmpegPath ? { ffmpegPath } : {}),
    ...(ffprobePath ? { ffprobePath } : {}),
    ...(rubberbandPath ? { rubberbandPath } : {}),
    ...(keyfinderPath ? { keyfinderPath } : {}),
  });
}
