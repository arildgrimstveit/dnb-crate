import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { buildKeyedDnbPcm } from "../../../packages/audio-analysis/src/synthetic-dnb.ts";
import { buildLevelStepWav } from "../../../packages/catalog/src/wav-fixture.ts";

export type SyntheticCrateClass =
  | "standard-demo"
  | "late-drops"
  | "mixed-bpm"
  | "duplicate-edits"
  | "quiet-intros"
  | "tiny-3-track"
  | "unicode-spaces";

export type GeneratedSyntheticTrack = {
  filePath: string;
  title: string;
  artist: string;
  bpm: number;
  musicalKey: string;
};

function pcmToMonoWavBuffer(
  samples: Float32Array,
  sampleRateHz: number,
  tags: { title: string; artist: string },
): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    data.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, 4, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(sampleRateHz, 12);
  fmt.writeUInt32LE(sampleRateHz * 2, 16);
  fmt.writeUInt16LE(2, 20);
  fmt.writeUInt16LE(16, 22);

  const dataChunk = Buffer.alloc(8 + data.length);
  dataChunk.write("data", 0, 4, "ascii");
  dataChunk.writeUInt32LE(data.length, 4);
  data.copy(dataChunk, 8);

  const infoChunk = (id: string, value: string): Buffer => {
    const payload = Buffer.concat([Buffer.from(value, "utf8"), Buffer.from([0])]);
    const padded = payload.length % 2 === 1 ? Buffer.concat([payload, Buffer.from([0])]) : payload;
    const header = Buffer.alloc(8);
    header.write(id, 0, 4, "ascii");
    header.writeUInt32LE(payload.length, 4);
    return Buffer.concat([header, padded]);
  };
  const infoBody = Buffer.concat([
    Buffer.from("INFO", "ascii"),
    infoChunk("INAM", tags.title),
    infoChunk("IART", tags.artist),
  ]);
  const list = Buffer.alloc(8 + infoBody.length);
  list.write("LIST", 0, 4, "ascii");
  list.writeUInt32LE(infoBody.length, 4);
  infoBody.copy(list, 8);

  const inner = Buffer.concat([Buffer.from("WAVE", "ascii"), fmt, dataChunk, list]);
  const riff = Buffer.alloc(8 + inner.length);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(inner.length, 4);
  inner.copy(riff, 8);
  return riff;
}

/**
 * W1.3: generate deterministic synthetic difficult folders for `--mode cold`
 * benchmark runs (zero copyrighted material, clean isolated fixtures).
 */
export async function generateSyntheticCrate(
  crateClass: SyntheticCrateClass,
  baseDir: string,
): Promise<{ folder: string; tracks: GeneratedSyntheticTrack[] }> {
  const folder =
    crateClass === "unicode-spaces"
      ? path.join(baseDir, "DnB Cräte — Ümlaut & Spaces")
      : path.join(baseDir, crateClass);
  await mkdir(folder, { recursive: true });
  const tracks: GeneratedSyntheticTrack[] = [];

  const writeKeyed = async (spec: {
    fileName: string;
    title: string;
    artist: string;
    bpm: number;
    key: string;
    introBars?: number;
    dropBars?: number;
    breakdownBars?: number;
    drop2Bars?: number;
    outroBars?: number;
  }) => {
    const pcm = buildKeyedDnbPcm({
      bpm: spec.bpm,
      key: spec.key,
      sampleRateHz: 22_050,
      introBars: spec.introBars ?? 16,
      dropBars: spec.dropBars ?? 48,
      breakdownBars: spec.breakdownBars ?? 16,
      drop2Bars: spec.drop2Bars ?? 32,
      outroBars: spec.outroBars ?? 16,
    });
    const filePath = path.join(folder, spec.fileName);
    await writeFile(
      filePath,
      pcmToMonoWavBuffer(pcm.samples, pcm.sampleRateHz, {
        title: spec.title,
        artist: spec.artist,
      }),
    );
    tracks.push({
      filePath,
      title: spec.title,
      artist: spec.artist,
      bpm: spec.bpm,
      musicalKey: spec.key,
    });
  };

  if (crateClass === "standard-demo" || crateClass === "unicode-spaces") {
    const keys = ["Am", "Dm", "Em", "Am", "Dm", "Em"];
    for (let i = 0; i < keys.length; i += 1) {
      const prefix = crateClass === "unicode-spaces" ? `0${i + 1} Café Track — ` : `0${i + 1}-`;
      await writeKeyed({
        fileName: `${prefix}Roller-${i + 1}.wav`,
        title: `Roller ${i + 1}`,
        artist: `Synth Artist ${i + 1}`,
        bpm: 174,
        key: keys[i]!,
      });
    }
  } else if (crateClass === "tiny-3-track") {
    const keys = ["Am", "Dm", "Em"];
    for (let i = 0; i < keys.length; i += 1) {
      await writeKeyed({
        fileName: `tiny-${i + 1}.wav`,
        title: `Tiny ${i + 1}`,
        artist: `Mini Artist ${i + 1}`,
        bpm: 174,
        key: keys[i]!,
      });
    }
  } else if (crateClass === "mixed-bpm") {
    const bpms = [170, 174, 176, 172, 174, 176];
    const keys = ["Am", "Dm", "Am", "Em", "Dm", "Am"];
    for (let i = 0; i < bpms.length; i += 1) {
      await writeKeyed({
        fileName: `mixed-${bpms[i]}-${i + 1}.wav`,
        title: `Tempo ${bpms[i]} #${i + 1}`,
        artist: `Tempo Artist ${i + 1}`,
        bpm: bpms[i]!,
        key: keys[i]!,
      });
    }
  } else if (crateClass === "late-drops") {
    const keys = ["Am", "Dm", "Em", "Am", "Dm"];
    for (let i = 0; i < keys.length; i += 1) {
      await writeKeyed({
        fileName: `late-drop-${i + 1}.wav`,
        title: `Late Drop ${i + 1}`,
        artist: `Late Artist ${i + 1}`,
        bpm: 174,
        key: keys[i]!,
        introBars: 48,
        dropBars: 48,
        breakdownBars: 8,
        drop2Bars: 0,
        outroBars: 16,
      });
    }
  } else if (crateClass === "duplicate-edits") {
    await writeKeyed({
      fileName: "tune-original.wav",
      title: "Midnight Signal",
      artist: "Twin Artist",
      bpm: 174,
      key: "Am",
    });
    await writeKeyed({
      fileName: "tune-vip.wav",
      title: "Midnight Signal - VIP",
      artist: "Twin Artist",
      bpm: 174,
      key: "Am",
    });
    await writeKeyed({
      fileName: "tune-remix.wav",
      title: "Midnight Signal (Guest Remix)",
      artist: "Twin Artist, Guest",
      bpm: 174,
      key: "Am",
    });
    for (let i = 0; i < 4; i += 1) {
      await writeKeyed({
        fileName: `unique-${i + 1}.wav`,
        title: `Distinct Tune ${i + 1}`,
        artist: `Soloist ${i + 1}`,
        bpm: 174,
        key: i % 2 === 0 ? "Dm" : "Em",
      });
    }
  } else if (crateClass === "quiet-intros") {
    // Mix of quiet-intro / loud-body tracks and standard tracks.
    for (let i = 0; i < 4; i += 1) {
      const filePath = path.join(folder, `quiet-intro-${i + 1}.wav`);
      const wav = buildLevelStepWav({
        durationMs: 140_000,
        boundaryMs: 40_000,
        stepLu: i % 2 === 0 ? 6 : -6,
      });
      await writeFile(filePath, wav);
      tracks.push({
        filePath,
        title: `quiet-intro-${i + 1}`,
        artist: `Dynamic Artist ${i + 1}`,
        bpm: 174,
        musicalKey: "Am",
      });
    }
  }

  return { folder, tracks };
}
