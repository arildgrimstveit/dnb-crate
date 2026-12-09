import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  INTERMEDIATE_PCM_CODEC,
  clampMakeupDb,
  resolveRubberbandCli,
  rubberbandCliArgs,
} from "../src/rubberband-cli.ts";

describe("rubberband CLI", () => {
  it("keeps R3 intermediates in float", () => {
    expect(INTERMEDIATE_PCM_CODEC).toBe("pcm_f32le");
  });

  it("uses R3 fine and the FFmpeg tempo multiple", () => {
    const args = rubberbandCliArgs(174 / 175, "in.wav", "out.wav");
    expect(args[0]).toBe("-3");
    expect(args[1]).toBe("-T");
    expect(Number(args[2])).toBeCloseTo(174 / 175, 8);
    expect(args).toContain("--centre-focus");
    expect(args.at(-2)).toBe("in.wav");
    expect(args.at(-1)).toBe("out.wav");
  });

  it("clamps R3 makeup so a silent/wet mismatch cannot explode", () => {
    expect(clampMakeupDb(12)).toBe(6);
    expect(clampMakeupDb(-9)).toBe(-6);
    expect(clampMakeupDb(2.9)).toBeCloseTo(2.9, 5);
  });

  it("resolves env, explicit, or bundled Rubber Band CLI when present", () => {
    const found = resolveRubberbandCli();
    if (found) {
      expect(found.replaceAll("\\", "/")).toMatch(/rubberband(?:-r3)?(?:\.exe)?$/i);
    } else {
      expect(found).toBeNull();
    }
  });

  it("discovers rubberband on PATH and respects explicit > env > bundled > PATH precedence (P0.6)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rb-path-test-"));
    try {
      const explicitFile = path.join(dir, "explicit-rb");
      const envFile = path.join(dir, "env-rb");
      const pathDir = path.join(dir, "bin");
      const bundledDir = path.join(dir, "bundled");
      const pathBin = path.join(
        pathDir,
        process.platform === "win32" ? "rubberband-r3.exe" : "rubberband-r3",
      );
      const bundledBin = path.join(
        bundledDir,
        process.platform === "win32" ? "rubberband.exe" : "rubberband",
      );
      writeFileSync(explicitFile, "");
      writeFileSync(envFile, "");
      mkdirSync(pathDir, { recursive: true });
      mkdirSync(bundledDir, { recursive: true });
      writeFileSync(pathBin, "");
      writeFileSync(bundledBin, "");

      expect(
        resolveRubberbandCli(explicitFile, {
          envPath: envFile,
          bundledDir,
          pathEnv: pathDir,
        }),
      ).toBe(explicitFile);
      expect(
        resolveRubberbandCli(null, {
          envPath: envFile,
          bundledDir,
          pathEnv: pathDir,
        }),
      ).toBe(envFile);
      expect(
        resolveRubberbandCli(null, {
          envPath: null,
          bundledDir,
          pathEnv: pathDir,
        }),
      ).toBe(bundledBin);
      expect(
        resolveRubberbandCli(null, {
          envPath: null,
          bundledDir: null,
          pathEnv: pathDir,
        }),
      ).toBe(pathBin);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
