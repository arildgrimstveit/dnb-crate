/**
 * W4.3: environment & native dependency doctor that runs WITHOUT a config file.
 * Checks Node >= 24, FFmpeg & ffprobe filters/encoders, Rubber Band R3, and
 * optional KeyFinder, printing platform-specific install actions.
 *
 * Usage:
 *   pnpm setup:check
 */
import {
  createNodeProcessRunner,
  detectFfmpeg,
  ffmpegAlignedReady,
  resolveRubberbandCli,
} from "../../packages/audio-renderer/src/index.ts";
import { probeKeyEngine } from "../../packages/catalog/src/analysis/key-engine.ts";

type CheckRow = {
  name: string;
  required: boolean;
  ok: boolean;
  detail: string;
  nextAction: string | null;
};

const runner = createNodeProcessRunner();
const checks: CheckRow[] = [];
const platform = process.platform;

// 1. Node version
const nodeMajor = Number(process.versions.node.split(".")[0]);
checks.push({
  name: "node",
  required: true,
  ok: Number.isFinite(nodeMajor) && nodeMajor >= 24,
  detail: `Node.js ${process.versions.node}`,
  nextAction: nodeMajor >= 24 ? null : "Install Node.js 24+ (https://nodejs.org/).",
});

// 2. FFmpeg & ffprobe filters/encoders
const ffmpegHint =
  platform === "darwin"
    ? "brew install ffmpeg"
    : platform === "win32"
      ? "winget install --id=Gyan.FFmpeg -e"
      : "sudo apt-get install -y ffmpeg";
let ffmpegOk = false;
let ffmpegDetail = "not found";
try {
  const bins = await detectFfmpeg(runner, {
    ffmpegPath: process.env.DNB_CRATE_FFMPEG_PATH ?? "ffmpeg",
    ffprobePath: process.env.DNB_CRATE_FFPROBE_PATH ?? "ffprobe",
  });
  if (bins && ffmpegAlignedReady(bins)) {
    const enc = await runner.run({
      executable: bins.ffmpegPath,
      args: ["-hide_banner", "-encoders"],
      timeoutMs: 10_000,
    });
    const out = `${enc.stdout}\n${enc.stderr}`;
    const hasEnc = enc.exitCode === 0 && /\bflac\b/.test(out) && /\bpcm_s16le\b/.test(out);
    ffmpegOk = hasEnc;
    ffmpegDetail = hasEnc
      ? `ffmpeg ${bins.ffmpegVersion ?? "ok"} / ffprobe ${bins.ffprobeVersion ?? "ok"}`
      : "missing flac or pcm_s16le encoder";
  } else if (bins) {
    ffmpegDetail =
      "missing required audio filters (acrossfade/ebur128/alimiter/lowpass/highpass/asplit/amix/afade)";
  }
} catch {
  ffmpegDetail = "execution failed";
}
checks.push({
  name: "ffmpeg",
  required: true,
  ok: ffmpegOk,
  detail: ffmpegDetail,
  nextAction: ffmpegOk ? null : `Install FFmpeg (${ffmpegHint}) or set DNB_CRATE_FFMPEG_PATH.`,
});

// 3. Rubber Band R3
const rbHint =
  platform === "darwin"
    ? "brew install rubberband"
    : platform === "win32"
      ? "Download Rubber Band 4 CLI into tools/rubberband-cli/ or put rubberband.exe on PATH"
      : "sudo apt-get install -y rubberband-cli";
const rbPath = resolveRubberbandCli();
let rbOk = false;
let rbDetail = "not found";
if (rbPath) {
  try {
    const probe = await runner.run({ executable: rbPath, args: ["-V"], timeoutMs: 10_000 });
    const text = `${probe.stdout}\n${probe.stderr}`.trim();
    const match = /\b(\d+)\.(\d+)/.exec(text);
    const major = match ? Number(match[1]) : 0;
    rbOk = probe.exitCode === 0 && major >= 3;
    rbDetail = rbOk ? `${rbPath} (v${match?.[0] ?? "3+"})` : `${rbPath} (version < 3 or failed)`;
  } catch {
    rbDetail = `${rbPath} (failed to execute)`;
  }
}
checks.push({
  name: "rubberband-r3",
  required: true,
  ok: rbOk,
  detail: rbDetail,
  nextAction: rbOk ? null : `${rbHint} (or set DNB_CRATE_RUBBERBAND_PATH).`,
});

// 4. Optional KeyFinder
let kfOk = false;
let kfDetail = "not found (optional — manual/published keys still work)";
try {
  const kf = await probeKeyEngine(
    {
      databasePath: ":memory:",
      libraryRoots: ["."],
      outputRoot: ".",
      logLevel: "error",
      supportedExtensions: [".wav"],
      ...(process.env.DNB_CRATE_KEYFINDER_PATH
        ? { keyfinderPath: process.env.DNB_CRATE_KEYFINDER_PATH }
        : {}),
    },
    runner,
  );
  kfOk = kf.available;
  if (kf.available) kfDetail = kf.identity ?? "available";
} catch {
  kfDetail = "configured keyfinderPath invalid";
}
checks.push({
  name: "keyfinder",
  required: false,
  ok: kfOk,
  detail: kfDetail,
  nextAction: kfOk
    ? null
    : "Optional: build tools/keyfinder-wav into tools/keyfinder-cli/ or set keyfinderPath.",
});

const ready = checks.filter((c) => c.required).every((c) => c.ok);
console.log(JSON.stringify({ ok: ready, platform, checks }, null, 2));
if (!ready) {
  process.exitCode = 1;
}
