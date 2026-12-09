import { mkdtemp, mkdir, rm, type statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { createFakeFfmpegRunner } from "@dnb-crate/audio-renderer";
import type { AppConfig } from "@dnb-crate/domain";

import { PreflightService } from "../src/preflight.ts";

const cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("W4.2 preflight completeness", () => {
  it("flags NODE_VERSION_UNSUPPORTED and OUTPUT_LOW_DISK with actionable nextAction", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dnb-preflight-"));
    cleanup.push(root);
    const lib = path.join(root, "lib");
    const out = path.join(root, "out");
    await mkdir(lib, { recursive: true });
    const config: AppConfig = {
      databasePath: path.join(root, "data", "crate.sqlite"),
      libraryRoots: [lib],
      outputRoot: out,
      logLevel: "error",
      supportedExtensions: [".wav"],
      analysis: { defaultEngine: "dnb-crate-dsp", keyAnalysis: "off" },
    };
    const preflight = new PreflightService(config, createFakeFfmpegRunner());

    const lowDiskAndOldNode = await preflight.check({
      targetDurationMinutes: 60,
      nodeVersion: "20.11.0",
      statfsFn: (() =>
        Promise.resolve({
          type: 0,
          bsize: 4096,
          blocks: 100_000,
          bfree: 12_800,
          bavail: 12_800, // ~50 MiB < 900 MiB required
          files: 0,
          ffree: 0,
        })) as unknown as typeof statfs,
    });

    expect(lowDiskAndOldNode.ready).toBe(false);
    const nodeIssue = lowDiskAndOldNode.issues.find((i) => i.code === "NODE_VERSION_UNSUPPORTED");
    const diskIssue = lowDiskAndOldNode.issues.find((i) => i.code === "OUTPUT_LOW_DISK");
    expect(nodeIssue).toBeDefined();
    expect(nodeIssue!.nextAction).toContain("Node.js 24");
    expect(diskIssue).toBeDefined();
    expect(diskIssue!.nextAction).toContain("outputRoot");
  });
});
