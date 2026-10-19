import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ProcessRunner, RunRequest, RunResult } from "./runner.ts";

function buildSineWav(durationMs: number, sampleRate = 48_000): Buffer {
  const frameCount = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const data = Buffer.alloc(frameCount * 4);
  for (let i = 0; i < frameCount; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000);
    data.writeInt16LE(sample, i * 4);
    data.writeInt16LE(sample, i * 4 + 2);
  }
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, 4, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(2, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * 4, 16);
  fmt.writeUInt16LE(4, 20);
  fmt.writeUInt16LE(16, 22);
  const dataChunk = Buffer.alloc(8 + data.length);
  dataChunk.write("data", 0, 4, "ascii");
  dataChunk.writeUInt32LE(data.length, 4);
  data.copy(dataChunk, 8);
  const inner = Buffer.concat([Buffer.from("WAVE", "ascii"), fmt, dataChunk]);
  const riff = Buffer.alloc(8 + inner.length);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(inner.length, 4);
  inner.copy(riff, 8);
  return riff;
}

function inputPathFromArgs(args: string[]): string | null {
  const index = args.indexOf("-i");
  if (index < 0) {
    return null;
  }
  return args[index + 1] ?? null;
}

/** Seconds from a leading `-ss <value>` (input seek), null when absent. */
function seekSecFromArgs(args: string[]): number | null {
  const index = args.indexOf("-ss");
  if (index < 0) {
    return null;
  }
  const value = Number(args[index + 1]);
  return Number.isFinite(value) ? value : null;
}

function lastOutputPath(args: string[]): string | null {
  const last = args.at(-1);
  if (!last || last === "-" || last.startsWith("-")) {
    return null;
  }
  if (args.includes("pipe:1") && last === "pipe:1") {
    return null;
  }
  return last;
}

/**
 * In-process FFmpeg stand-in for unit tests. Writes a short WAV and English ebur128 text.
 */
export function createFakeFfmpegRunner(
  options: {
    delayMs?: number;
    failOn?: "mix" | "probe" | "never";
    hangUntilAbort?: boolean;
    /** ffprobe duration. Default 1s; catalog fixture renders use 15s to match the two-track plan. */
    probeDurationSec?: number;
    eburIntegratedLufs?: number | null;
    eburTruePeakDb?: number | null;
    /** L00: optional per-input override, now also receiving the input-seek
     * offset (`-ss` seconds, null when the run measures the whole file).
     * Lets tests script DIFFERENT integrated values for windows on either
     * side of a join boundary on the same master — the shape of the 19
     * October incident (-14.3 LUFS before, -20.8 LUFS after). */
    eburForInput?: (
      inputPath: string,
      seekSec: number | null,
    ) =>
      | {
          integratedLufs?: number | null;
          truePeakDb?: number | null;
          /** L05: scripted per-frame short-term series for whole-file curve
           * measurement (measureLoudnessSeries): one line per frame at its
           * source time. When provided, the curve replaces the default
           * constant-value text; the integrated/peak summary is appended
           * only when those overrides are also set. */
          frames?: Array<{
            timeMs: number;
            shortTermLufs: number | null;
            momentaryLufs?: number | null;
          }>;
        }
      | null
      | undefined;
  } = {},
): ProcessRunner {
  const failOn = options.failOn ?? "never";
  // L05: render outputs this runner WROTE measure as a full-length
  // per-frame curve (a real ffmpeg logs ~100 frames/s), so the
  // continuous-curve level check has realistic coverage. Library
  // sources the tests wrote keep the short 4-frame default text the
  // analysis tests pin.
  const writtenByRunner = new Set<string>();
  return {
    async run(request: RunRequest): Promise<RunResult> {
      if (request.abortSignal?.aborted) {
        return { exitCode: 1, signal: "SIGTERM", stdout: "", stderr: "aborted" };
      }
      // Rubber Band R3 capability probe (preflight --help): answer with
      // plausible banner text so the default-workflow check passes under
      // the fake runner exactly as it would with the real CLI.
      if (
        request.args.length === 1 &&
        request.args[0] === "--help" &&
        /rubber.?band/i.test(request.executable)
      ) {
        return {
          exitCode: 0,
          signal: null,
          stdout:
            "Rubber Band Library, Rubber Band CLI. R3 engine, fine and finer R3 forms,\n--centre-focus, --fine (-3) and --finer options. Tempo and pitch stretching.\n",
          stderr: "",
        };
      }
      if (options.hangUntilAbort) {
        const isMeta =
          request.args.includes("-encoders") ||
          request.args.includes("-version") ||
          request.args.includes("-filters") ||
          request.args.includes("-h") ||
          request.args.includes("-print_format") ||
          (request.args.includes("-filter_complex_script") && !request.args.includes("-i")) ||
          request.args.some((arg) => arg.includes("ebur128")) ||
          request.args.some((arg) => arg.includes("silencedetect"));
        if (!isMeta) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => resolve(), 30_000);
            request.abortSignal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
              },
              { once: true },
            );
          }).catch((error: unknown) => {
            if (error instanceof Error && error.name === "AbortError") {
              throw error;
            }
          });
          return { exitCode: 1, signal: "SIGTERM", stdout: "", stderr: "aborted" };
        }
      }
      if (options.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }

      const joined = `${request.executable} ${request.args.join(" ")}`;
      const isProbe = /ffprobe/i.test(request.executable) || request.args.includes("-print_format");
      const isVersion = request.args.includes("-version");
      const isFilters = request.args.includes("-filters");
      const isAfadeHelp =
        request.args.includes("-h") && request.args.some((arg) => arg.includes("afade"));
      const isEbur = request.args.some((arg) => arg.includes("ebur128"));
      const isSilence = request.args.some((arg) => arg.includes("silencedetect"));

      if (request.args.includes("-encoders"))
        return {
          exitCode: 0,
          signal: null,
          stdout: " A..... flac FLAC encoder\n A..... pcm_s16le PCM encoder\n",
          stderr: "",
        };
      if (isVersion) {
        const name = /ffprobe/i.test(request.executable) ? "ffprobe" : "ffmpeg";
        return {
          exitCode: 0,
          signal: null,
          stdout: `${name} version 7.0.2-test Copyright (c) fake\n`,
          stderr: "",
        };
      }
      if (isAfadeHelp) {
        return {
          exitCode: 0,
          signal: null,
          stdout: "Filter afade\n  silence, unity — start/end gain for partial fades\n",
          stderr: "",
        };
      }
      if (isFilters) {
        return {
          exitCode: 0,
          signal: null,
          stdout:
            " ... acrossfade\n ... ebur128\n ... alimiter\n ... aformat\n ... atrim\n ... atempo\n ... rubberband\n ... lowpass\n ... highpass\n ... asplit\n ... amix\n ... afade\n ... adelay\n",
          stderr: "",
        };
      }
      if (isProbe) {
        if (failOn === "probe") {
          return { exitCode: 1, signal: null, stdout: "", stderr: "Invalid data found" };
        }
        const probed = lastOutputPath(request.args);
        const codecName = probed?.toLowerCase().endsWith(".flac") ? "flac" : "pcm_s24le";
        const duration = (options.probeDurationSec ?? 1).toFixed(6);
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            streams: [
              {
                codec_type: "audio",
                codec_name: codecName,
                sample_rate: "48000",
                channels: 2,
                duration,
              },
            ],
            format: { duration },
          }),
          stderr: "",
        };
      }
      if (request.args.includes("chromaprint")) {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ duration: 180, fingerprint: "FAKECHROMAPRINT" }),
          stderr: "",
        };
      }
      if (isEbur) {
        const input = inputPathFromArgs(request.args);
        const override = input
          ? options.eburForInput?.(input, seekSecFromArgs(request.args))
          : undefined;
        if (override === null) {
          request.onStderr?.("");
          return { exitCode: 0, signal: null, stdout: "", stderr: "" };
        }
        const integrated =
          override?.integratedLufs !== undefined
            ? override.integratedLufs
            : (options.eburIntegratedLufs ?? -14.2);
        const peak =
          override?.truePeakDb !== undefined
            ? override.truePeakDb
            : (options.eburTruePeakDb ?? -1.2);
        // L05: a scripted per-frame curve replaces the default constant
        // text; the summary is appended only when its values exist so a
        // curve-only override models "series parsed, summary missing".
        if (override?.frames != null) {
          const frameLines = override.frames.map((frame) => {
            const momentary =
              frame.momentaryLufs != null
                ? frame.momentaryLufs.toFixed(1)
                : frame.shortTermLufs != null
                  ? frame.shortTermLufs.toFixed(1)
                  : "-inf";
            const shortTerm = frame.shortTermLufs != null ? frame.shortTermLufs.toFixed(1) : "-inf";
            return `[Parsed_ebur128_0 @ 0xfake] t: ${(frame.timeMs / 1000).toFixed(5)} TARGET:-23 LUFS M: ${momentary} S: ${shortTerm} I: ${integrated != null ? integrated.toFixed(1) : "-inf"} LUFS LRA: 0.0 LU peak: ${peak != null ? peak.toFixed(2) : "-inf"} dBFS`;
          });
          const summary =
            integrated == null || peak == null
              ? ""
              : `Summary:\n  Integrated loudness:\n    I:         ${integrated.toFixed(1)} LUFS\n  True peak:\n    Peak:       ${peak.toFixed(2)} dBFS\n`;
          const text = [...frameLines, summary].filter((part) => part.length > 0).join("\n");
          request.onStderr?.(text);
          return { exitCode: 0, signal: null, stdout: "", stderr: text };
        }
        if (integrated == null || peak == null) {
          request.onStderr?.("");
          return { exitCode: 0, signal: null, stdout: "", stderr: "" };
        }
        // L05: outputs this runner wrote measure as a full-length curve
        // (all-valid frames at the summary level over the probed
        // duration) so continuous-curve checks see realistic coverage;
        // every other input keeps the pinned 4-frame text.
        if (input != null && writtenByRunner.has(input)) {
          const spanMs = Math.max(1, options.probeDurationSec ?? 1) * 1000;
          const lines: string[] = [];
          for (let t = 100; t <= spanMs; t += 100) {
            lines.push(
              `[Parsed_ebur128_0 @ 0xfake] t: ${(t / 1000).toFixed(5)} TARGET:-23 LUFS M: ${integrated.toFixed(1)} S: ${integrated.toFixed(1)} I: ${integrated.toFixed(1)} LUFS LRA: 0.0 LU peak: ${peak.toFixed(2)} dBFS`,
            );
          }
          lines.push(
            `Summary:\n  Integrated loudness:\n    I:         ${integrated.toFixed(1)} LUFS\n  True peak:\n    Peak:       ${peak.toFixed(2)} dBFS\n`,
          );
          const curveText = lines.join("\n");
          request.onStderr?.(curveText);
          return { exitCode: 0, signal: null, stdout: "", stderr: curveText };
        }
        const text = [
          // Q04: a few per-frame series lines (the real filter logs these
          // every ~100 ms) so time-indexed loudness population is testable;
          // the summary below is what the existing parsers read.
          `[Parsed_ebur128_0 @ 0xfake] t: 0.10000 TARGET:-23 LUFS M: ${(integrated + 0.3).toFixed(1)} S: ${(integrated + 0.2).toFixed(1)} I: ${integrated.toFixed(1)} LUFS LRA: 0.0 LU peak: ${peak.toFixed(2)} dBFS`,
          `[Parsed_ebur128_0 @ 0xfake] t: 0.20000 TARGET:-23 LUFS M: ${(integrated - 0.2).toFixed(1)} S: ${integrated.toFixed(1)} I: ${integrated.toFixed(1)} LUFS LRA: 0.0 LU peak: ${peak.toFixed(2)} dBFS`,
          `[Parsed_ebur128_0 @ 0xfake] t: 0.30000 TARGET:-23 LUFS M:  -inf S:  -inf I: ${integrated.toFixed(1)} LUFS LRA: 0.0 LU peak: ${peak.toFixed(2)} dBFS`,
          `[Parsed_ebur128_0 @ 0xfake] t: 0.40000 TARGET:-23 LUFS M: ${(integrated + 0.1).toFixed(1)} S: ${(integrated - 0.1).toFixed(1)} I: ${integrated.toFixed(1)} LUFS LRA: 0.0 LU peak: ${peak.toFixed(2)} dBFS`,
          `Summary:\n  Integrated loudness:\n    I:         ${integrated.toFixed(1)} LUFS\n  True peak:\n    Peak:       ${peak.toFixed(2)} dBFS\n`,
        ].join("\n");
        request.onStderr?.(text);
        return { exitCode: 0, signal: null, stdout: "", stderr: text };
      }
      if (isSilence) {
        return { exitCode: 0, signal: null, stdout: "", stderr: "" };
      }
      if (failOn === "mix" && !isProbe) {
        return { exitCode: 1, signal: null, stdout: "", stderr: "Error opening input files" };
      }

      const output = lastOutputPath(request.args);
      if (output && output !== "-") {
        await mkdir(path.dirname(output), { recursive: true });
        await writeFile(output, buildSineWav(1000));
        writtenByRunner.add(output);
        // renderMix/encodeListenFlac stage to `<final>.partial.wav` /
        // `<final>.partial.flac` and rename after encoding: the renamed
        // destination is also "written by this runner".
        if (output.endsWith(".partial.wav")) {
          writtenByRunner.add(output.slice(0, -".partial.wav".length));
        }
        if (output.endsWith(".partial.flac")) {
          writtenByRunner.add(output.slice(0, -".partial.flac".length));
        }
        const progress = "out_time_us=1000000\nprogress=end\n";
        request.onStdout?.(progress);
        return { exitCode: 0, signal: null, stdout: progress, stderr: "" };
      }
      return { exitCode: 0, signal: null, stdout: "", stderr: joined };
    },
  };
}
