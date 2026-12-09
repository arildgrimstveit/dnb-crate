import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runConfigInit } from "../src/commands/config-init.ts";

const cleanup: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("W4.1 config:init", () => {
  it("initializes config with spaces/non-ASCII paths, refuses overwrite without --force, and rejects overlapping output", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const root = await mkdtemp(path.join(os.tmpdir(), "dnb-init-"));
    cleanup.push(root);
    const library = path.join(root, "DnB Cräte — Spaced");
    const output = path.join(root, "out dir");
    const db = path.join(root, "data", "crate.sqlite");
    const cfg = path.join(root, "dnb-crate.config.json");
    await mkdir(library, { recursive: true });

    const created = await runConfigInit([
      "--library",
      library,
      "--output",
      output,
      "--database",
      db,
      "--config",
      cfg,
    ]);
    expect(created.configPath).toBe(cfg);
    expect(created.libraryRoots).toEqual([library]);
    const written = JSON.parse(await readFile(cfg, "utf8")) as { libraryRoots: string[] };
    expect(written.libraryRoots).toEqual([library]);

    // Refuses overwrite without --force
    await expect(
      runConfigInit(["--library", library, "--output", output, "--database", db, "--config", cfg]),
    ).rejects.toThrow(/already exists/);

    // Overwrites cleanly with --force
    const overwritten = await runConfigInit([
      "--library",
      library,
      "--output",
      output,
      "--database",
      db,
      "--config",
      cfg,
      "--force",
    ]);
    expect(overwritten.configPath).toBe(cfg);

    // Rejects output inside library root
    await expect(
      runConfigInit([
        "--library",
        library,
        "--output",
        path.join(library, "nested-out"),
        "--database",
        db,
        "--config",
        path.join(root, "other.json"),
      ]),
    ).rejects.toThrow(/separate/);

    // Rejects missing library folder with actionable error
    await expect(
      runConfigInit([
        "--library",
        path.join(root, "does-not-exist"),
        "--output",
        output,
        "--database",
        db,
        "--config",
        path.join(root, "missing.json"),
      ]),
    ).rejects.toThrow(/does not exist/);
  });
});
