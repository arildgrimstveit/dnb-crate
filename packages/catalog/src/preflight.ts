import { access, mkdir, mkdtemp, realpath, rm, stat, statfs } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import {
  probeAudioFile,
  resolveRubberbandCli,
  sha256File,
  detectFfmpeg,
  ffmpegAlignedReady,
  type ProcessRunner,
} from "@dnb-crate/audio-renderer";
import { resolvePlanRateRegionsVersion, type SetPlanV1, type AppConfig } from "@dnb-crate/domain";
import { probeKeyEngine } from "./analysis/key-engine.ts";
import { isPathInsideRoot } from "./paths.ts";

export type MixIssue = {
  code: string;
  severity: "error" | "warning";
  stage: string;
  trackIds?: string[];
  count?: number;
  retryable: boolean;
  message: string;
  nextAction: string;
};
export class PreflightService {
  constructor(
    private config: AppConfig,
    private runner: ProcessRunner,
  ) {}
  async keyIdentity(): Promise<string | null> {
    if (this.config.analysis?.keyAnalysis === "off") return null;
    try {
      return (await probeKeyEngine(this.config, this.runner)).identity ?? null;
    } catch {
      return null;
    }
  }

  /** Shared R3 CLI validation (checkPlan and the early capability check
   * must agree on what "usable" means). */
  private async rubberbandReady(): Promise<boolean> {
    const executable = resolveRubberbandCli(this.config.rubberbandPath);
    if (!executable) {
      return false;
    }
    try {
      const result = await this.runner.run({ executable, args: ["--help"], timeoutMs: 10_000 });
      const out = result.stdout + result.stderr;
      return (
        !result.timedOut && /rubber.?band/i.test(out) && /fine|finer|R3|--centre-focus/i.test(out)
      );
    } catch {
      return false;
    }
  }

  async checkPlan(plan: SetPlanV1): Promise<MixIssue[]> {
    if (
      resolvePlanRateRegionsVersion(plan).version !== 2 &&
      !plan.entries.some((entry) => Math.abs(entry.playbackRate - 1) > 0.000001)
    )
      return [];
    if (await this.rubberbandReady()) {
      return [];
    }
    return [
      {
        code: "RUBBERBAND_REQUIRED",
        severity: "error",
        stage: "validate",
        retryable: true,
        message:
          "The actual plan requires standalone Rubber Band R3 for its timing/stretch policy.",
        nextAction: "Install Rubber Band 3 or later and configure rubberbandPath, then resume.",
      },
    ];
  }

  async verifyOutput(
    relative: string,
    durationMs: number,
    checksum?: string | null,
    abortSignal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const root = await realpath(this.config.outputRoot);
      const file = await realpath(path.resolve(root, relative));
      if (!isPathInsideRoot(file, root)) return false;
      if (checksum && (await sha256File(file)) !== checksum) return false;
      const runner: ProcessRunner = {
        run: (request) => this.runner.run({ ...request, timeoutMs: 180_000, abortSignal }),
      };
      const binaries = await detectFfmpeg(runner, {
        ffmpegPath: this.config.ffmpegPath ?? "ffmpeg",
        ffprobePath: this.config.ffprobePath ?? "ffprobe",
      });
      if (!binaries) return false;
      const probe = await probeAudioFile(runner, binaries, file);
      if (Math.abs(probe.durationMs - durationMs) > 1000) return false;
      const decode = await runner.run({
        executable: binaries.ffmpegPath,
        args: ["-nostdin", "-v", "error", "-xerror", "-i", file, "-f", "null", "-"],
      });
      return decode.exitCode === 0 && !decode.timedOut;
    } catch {
      return false;
    }
  }

  async check(options?: {
    targetDurationMinutes?: number;
    nodeVersion?: string;
    statfsFn?: typeof statfs;
  }): Promise<{
    ready: boolean;
    issues: MixIssue[];
    dependencies: Record<string, string | null>;
  }> {
    const issues: MixIssue[] = [];
    const dependencies: Record<string, string | null> = {
      keyfinder: null,
      ffmpeg: null,
      ffprobe: null,
      rubberband: null,
    };
    const issue = (
      code: string,
      message: string,
      nextAction: string,
      severity: "error" | "warning" = "error",
    ) => issues.push({ code, severity, stage: "preflight", retryable: true, message, nextAction });

    // W4.2: Node >= 24 check (built-in node:sqlite and modern fs APIs).
    const nodeVer = options?.nodeVersion ?? process.versions.node;
    const nodeMajor = Number(nodeVer.split(".")[0]);
    if (!Number.isFinite(nodeMajor) || nodeMajor < 24) {
      issue(
        "NODE_VERSION_UNSUPPORTED",
        `Node.js ${nodeVer} is unsupported; DnB Crate requires Node.js 24 or later.`,
        "Install Node.js 24+ (https://nodejs.org/) and re-run preflight.",
      );
    }

    // W4.2: database path writability check.
    if (this.config.databasePath !== ":memory:") {
      try {
        const dbAbs = path.resolve(this.config.databasePath);
        const dbDir = path.dirname(dbAbs);
        await mkdir(dbDir, { recursive: true });
        await access(dbDir, constants.W_OK);
        try {
          await access(dbAbs, constants.F_OK);
          await access(dbAbs, constants.W_OK);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err;
          }
        }
      } catch {
        issue(
          "DATABASE_UNWRITABLE",
          "databasePath or its parent directory is not writable.",
          "Check databasePath permissions or point databasePath at a writable directory.",
        );
      }
    }
    const roots: string[] = [];
    for (const [index, root] of this.config.libraryRoots.entries()) {
      try {
        if (!(await stat(root)).isDirectory()) throw new Error();
        await access(root, constants.R_OK);
        roots.push(await realpath(root));
      } catch {
        issue(
          "LIBRARY_ROOT_UNREADABLE",
          `Configured library root ${index + 1} is unreadable.`,
          "Correct libraryRoots and directory permissions.",
          "warning",
        );
      }
    }
    if (!roots.length)
      issue(
        "NO_READABLE_ROOT",
        "No configured library root is readable.",
        "Configure libraryRoots to contain a readable music folder.",
      );
    try {
      await mkdir(this.config.outputRoot, { recursive: true });
      const output = await realpath(this.config.outputRoot);
      if (roots.some((root) => isPathInsideRoot(output, root) || isPathInsideRoot(root, output))) {
        issue(
          "OUTPUT_CONTAINMENT",
          "outputRoot overlaps a library root.",
          "Configure a separate outputRoot outside libraryRoots.",
        );
      } else {
        const probe = await mkdtemp(path.join(output, ".dnb-write-"));
        await rm(probe, { recursive: true });
        // W4.2: free disk space estimate for master + listen + float pairwise
        // intermediates (~15 MiB/min, minimum 256 MiB floor).
        const statfsImpl = options?.statfsFn ?? statfs;
        try {
          const fsStats = await statfsImpl(output);
          const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
          const durationMin = Math.max(15, options?.targetDurationMinutes ?? 60);
          const requiredBytes = Math.max(256, durationMin * 15) * 1024 * 1024;
          if (Number.isFinite(freeBytes) && freeBytes < requiredBytes) {
            const freeMb = Math.round(freeBytes / (1024 * 1024));
            const needMb = Math.round(requiredBytes / (1024 * 1024));
            issue(
              "OUTPUT_LOW_DISK",
              `outputRoot has only ~${freeMb} MiB free; a ${durationMin}-minute render needs at least ~${needMb} MiB for master, listen copy, and float intermediates.`,
              "Free disk space under outputRoot or configure outputRoot on a drive with more free space.",
            );
          }
        } catch {
          // statfs unsupported on exotic filesystems; leave unblocked.
        }
      }
    } catch {
      issue(
        "OUTPUT_UNWRITABLE",
        "outputRoot is not writable.",
        "Correct outputRoot and directory permissions.",
      );
    }
    try {
      const binaries = await detectFfmpeg(
        { run: (request) => this.runner.run({ ...request, timeoutMs: 10_000 }) },
        {
          ffmpegPath: this.config.ffmpegPath ?? "ffmpeg",
          ffprobePath: this.config.ffprobePath ?? "ffprobe",
        },
      );
      if (binaries) {
        const encoders = await this.runner.run({
          executable: binaries.ffmpegPath,
          args: ["-hide_banner", "-encoders"],
          timeoutMs: 10_000,
        });
        const names = encoders.stdout + encoders.stderr;
        if (
          encoders.exitCode !== 0 ||
          encoders.timedOut ||
          !/\bflac\b/.test(names) ||
          !/\bpcm_s16le\b/.test(names)
        )
          issue(
            "FFMPEG_ENCODER_UNAVAILABLE",
            "FFmpeg lacks FLAC or PCM output encoding.",
            "Install an FFmpeg build with flac and pcm_s16le encoders.",
          );
      }
      dependencies.ffmpeg = binaries?.ffmpegVersion ?? null;
      dependencies.ffprobe = binaries?.ffprobeVersion ?? null;
      if (!binaries || !ffmpegAlignedReady(binaries)) {
        const ffmpegHint =
          process.platform === "darwin"
            ? "Install FFmpeg (`brew install ffmpeg`) or configure ffmpegPath and ffprobePath."
            : process.platform === "win32"
              ? "Install FFmpeg (`winget install --id=Gyan.FFmpeg -e`) or configure ffmpegPath and ffprobePath."
              : "Install FFmpeg (`sudo apt-get install ffmpeg`) or configure ffmpegPath and ffprobePath.";
        issue(
          "FFMPEG_UNAVAILABLE",
          "FFmpeg/ffprobe or required audio filters are unavailable.",
          ffmpegHint,
        );
      }
    } catch {
      issue(
        "FFMPEG_UNAVAILABLE",
        "FFmpeg/ffprobe could not be executed.",
        "Install supported FFmpeg and ffprobe; configure ffmpegPath and ffprobePath.",
      );
    }
    if (this.config.analysis?.keyAnalysis !== "off") {
      try {
        const keyfinder = await probeKeyEngine(this.config, this.runner);
        dependencies.keyfinder = keyfinder.identity ?? null;
        if (!keyfinder.available)
          issue(
            "KEYFINDER_UNAVAILABLE",
            "Automatic key detection is unavailable; existing valid keys may still satisfy the brief.",
            "Install keyfinder-cli or configure keyfinderPath.",
            "warning",
          );
      } catch {
        issue(
          "KEYFINDER_CONFIG_INVALID",
          "keyfinderPath is not a usable executable.",
          "Correct keyfinderPath or DNB_CRATE_KEYFINDER_PATH.",
        );
      }
    }
    // Q09 (12 October roadmap): R3 is a DEFAULT-WORKFLOW requirement, not
    // an optional nicety - newly generated plans stamp rate-regions v2,
    // whose tempo-matched joins render through the standalone CLI. Surface
    // it HERE, before scan/analysis/planning, with the exact next action,
    // instead of letting checkPlan fail after the expensive stages.
    const rubberbandExecutable = resolveRubberbandCli(this.config.rubberbandPath);
    dependencies.rubberband = rubberbandExecutable;
    if (!(await this.rubberbandReady())) {
      const installHint =
        process.platform === "darwin"
          ? "Install Rubber Band 3+ (`brew install rubberband`), put `rubberband` on PATH, or set `rubberbandPath` / `DNB_CRATE_RUBBERBAND_PATH`."
          : process.platform === "win32"
            ? "Download the Rubber Band 4 CLI into `tools/rubberband-cli/`, put `rubberband.exe` on PATH, or set `rubberbandPath` / `DNB_CRATE_RUBBERBAND_PATH`."
            : "Install Rubber Band 3+ (`sudo apt-get install rubberband-cli`), put `rubberband` on PATH, or set `rubberbandPath` / `DNB_CRATE_RUBBERBAND_PATH`.";
      issue(
        "RUBBERBAND_REQUIRED",
        "Standalone Rubber Band R3 is required for the default tempo-matching policy (join-only timing v2).",
        installHint,
      );
    }
    return { ready: !issues.some((item) => item.severity === "error"), issues, dependencies };
  }
}
