/**
 * W1.4: freeze an artist- and recording-family-disjoint tuning/holdout split
 * BEFORE any policy tuning (decision D3: ~30% of canonical artists, seeded).
 *
 * Writes `data/benchmark/holdout-v1.json` (gitignored, library-specific).
 * Refuses to overwrite an existing freeze unless `--force` is passed.
 *
 * Usage:
 *   tsx tools/scripts/benchmark/freeze-holdout.mts [--seed 20261018] [--fraction 0.30] [--force]
 */
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { loadConfig, recordingFamilyKeyFrom } from "../../../packages/domain/src/index.ts";
import { createCatalogRuntime } from "../../../packages/catalog/src/index.ts";
import { artistKey } from "../../../packages/catalog/src/planning/shared.ts";
import { readGitInfo } from "./report.mts";

export const DEFAULT_HOLDOUT_PATH = path.join("data", "benchmark", "holdout-v1.json");
export const DEFAULT_HOLDOUT_LOG_PATH = path.join("data", "benchmark", "holdout-log.json");

export type HoldoutEntry = {
  trackId: string;
  contentHash: string | null;
  fileFingerprint: string;
  familyKey: string;
  artistKeys: string[];
  split: "tuning" | "holdout";
};

export type HoldoutManifestV1 = {
  schemaVersion: 1;
  createdAt: string;
  creationSha: string;
  seed: number;
  fraction: number;
  manifestSha256: string;
  counts: {
    totalTracks: number;
    tuningTracks: number;
    holdoutTracks: number;
    totalArtists: number;
    holdoutArtists: number;
    totalFamilies: number;
    holdoutFamilies: number;
  };
  tracks: HoldoutEntry[];
};

function assertHoldoutManifestV1(raw: unknown): HoldoutManifestV1 {
  if (raw == null || typeof raw !== "object") {
    throw new Error("Holdout manifest must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.schemaVersion !== 1 ||
    !Array.isArray(obj.tracks) ||
    typeof obj.manifestSha256 !== "string"
  ) {
    throw new Error("Invalid holdout manifest (expected schemaVersion 1)");
  }
  return obj as HoldoutManifestV1;
}

export function seededUnit(seed: number, key: string): number {
  const digest = createHash("sha256").update(`${seed}:${key}`).digest();
  const n = digest.readUInt32BE(0);
  return n / 0x1_0000_0000;
}

function splitArtistKeys(rawArtist: string | null | undefined, fallbackKey: string): string[] {
  if (!rawArtist || rawArtist.trim().length === 0) {
    return [fallbackKey];
  }
  const parts = rawArtist
    .split(/,|&|\bfeat\.?\b|\bft\.?\b|\bx\b/i)
    .map((part) => part.trim().toLowerCase().replace(/\s+/g, " "))
    .filter((part) => part.length > 0);
  return parts.length > 0 ? [...new Set(parts)].sort((a, b) => a.localeCompare(b)) : [fallbackKey];
}

export async function loadHoldoutManifest(
  filePath = DEFAULT_HOLDOUT_PATH,
): Promise<HoldoutManifestV1> {
  const raw = await readFile(filePath, "utf8");
  return assertHoldoutManifestV1(JSON.parse(raw));
}

export async function recordHoldoutExposure(
  entry: {
    at: string;
    runId: string;
    milestone: string;
    gitSha: string;
    manifestSha256: string;
  },
  logPath = DEFAULT_HOLDOUT_LOG_PATH,
): Promise<void> {
  await mkdir(path.dirname(logPath), { recursive: true });
  let existing: Array<typeof entry> = [];
  try {
    const raw = await readFile(logPath, "utf8");
    existing = JSON.parse(raw) as Array<typeof entry>;
  } catch {
    existing = [];
  }
  existing.push(entry);
  await writeFile(logPath, `${JSON.stringify(existing, null, 2)}\n`);
}

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const opt = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const seed = Number(opt("--seed") ?? 20261018);
  const fraction = Number(opt("--fraction") ?? 0.3);
  const outPath = opt("--out") ?? DEFAULT_HOLDOUT_PATH;

  if (!force) {
    let exists = false;
    try {
      await access(outPath);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      console.error(
        `Holdout manifest already exists at ${outPath}. Refusing to overwrite a frozen split without --force.`,
      );
      process.exit(2);
    }
  }

  const config = loadConfig();
  const runtime = createCatalogRuntime(config, undefined, { passive: true });
  try {
    const allTracks = runtime.repository
      .listAll()
      .filter((track) => !track.fileMissing)
      .sort((a, b) => a.id.localeCompare(b.id));

    const trackMeta = allTracks.map((track) => {
      const familyKey = recordingFamilyKeyFrom({
        artist: track.artist,
        artistCanonical: track.artistCanonical,
        title: track.title,
      });
      const canonical = artistKey(track);
      const artists = splitArtistKeys(
        track.artistCanonical ?? track.artist,
        canonical ?? familyKey,
      );
      if (canonical && !artists.includes(canonical)) {
        artists.push(canonical);
        artists.sort((a, b) => a.localeCompare(b));
      }
      const dspStage = runtime.analyses.getStage(track.id, "dsp");
      return {
        trackId: track.id,
        contentHash: dspStage?.contentHash ?? null,
        fileFingerprint: track.fileFingerprint,
        familyKey,
        artistKeys: artists,
      };
    });

    const allArtists = [...new Set(trackMeta.flatMap((t) => t.artistKeys))].sort((a, b) =>
      a.localeCompare(b),
    );
    const holdoutArtists = new Set<string>();
    for (const artist of allArtists) {
      if (seededUnit(seed, `artist:${artist}`) < fraction) {
        holdoutArtists.add(artist);
      }
    }

    // Any family that has at least one holdout artist goes wholly to holdout
    // so remix/edition variants never straddle tuning and holdout.
    const holdoutFamilies = new Set<string>();
    for (const item of trackMeta) {
      if (item.artistKeys.some((artist) => holdoutArtists.has(artist))) {
        holdoutFamilies.add(item.familyKey);
      }
    }

    const entries = trackMeta.map((item) => ({
      ...item,
      split:
        item.artistKeys.some((artist) => holdoutArtists.has(artist)) ||
        holdoutFamilies.has(item.familyKey)
          ? ("holdout" as const)
          : ("tuning" as const),
    }));

    const git = readGitInfo();
    const allFamilies = new Set(entries.map((e) => e.familyKey));
    const tuningTracks = entries.filter((e) => e.split === "tuning").length;
    const holdoutTracks = entries.length - tuningTracks;
    const payloadHash = createHash("sha256")
      .update(JSON.stringify({ seed, fraction, entries }))
      .digest("hex");

    const manifest: HoldoutManifestV1 = assertHoldoutManifestV1({
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      creationSha: git.sha,
      seed,
      fraction,
      manifestSha256: payloadHash,
      counts: {
        totalTracks: entries.length,
        tuningTracks,
        holdoutTracks,
        totalArtists: allArtists.length,
        holdoutArtists: holdoutArtists.size,
        totalFamilies: allFamilies.size,
        holdoutFamilies: holdoutFamilies.size,
      },
      tracks: entries,
    });

    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(
      JSON.stringify(
        {
          path: outPath,
          manifestSha256: manifest.manifestSha256,
          counts: manifest.counts,
        },
        null,
        2,
      ),
    );
  } finally {
    await runtime.close();
  }
}

if (
  import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` ||
  process.argv[1]?.endsWith("freeze-holdout.mts")
) {
  await main();
}
