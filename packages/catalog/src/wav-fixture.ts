import { writeFile } from "node:fs/promises";

function infoChunk(id: string, value: string): Buffer {
  const payload = Buffer.concat([Buffer.from(value, "utf8"), Buffer.from([0])]);
  const padded = payload.length % 2 === 1 ? Buffer.concat([payload, Buffer.from([0])]) : payload;
  const header = Buffer.alloc(8);
  header.write(id, 0, 4, "ascii");
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, padded]);
}

export type WavFixtureOptions = {
  sampleRate?: number;
  durationMs?: number;
  frequencyHz?: number;
  title?: string;
  artist?: string;
  album?: string;
};

/** Small non-copyrighted sine WAV used in tests and local inspection fixtures. */
export function buildSineWav(options: WavFixtureOptions = {}): Buffer {
  const sampleRate = options.sampleRate ?? 44100;
  const durationMs = options.durationMs ?? 250;
  const frequencyHz = options.frequencyHz ?? 440;
  const frameCount = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const data = Buffer.alloc(frameCount * 2);
  for (let i = 0; i < frameCount; i += 1) {
    const sample = Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate);
    data.writeInt16LE(Math.round(sample * 16000), i * 2);
  }

  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, 4, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * 2, 16);
  fmt.writeUInt16LE(2, 20);
  fmt.writeUInt16LE(16, 22);

  const dataChunk = Buffer.alloc(8 + data.length);
  dataChunk.write("data", 0, 4, "ascii");
  dataChunk.writeUInt32LE(data.length, 4);
  data.copy(dataChunk, 8);

  const infoParts: Buffer[] = [];
  if (options.title) {
    infoParts.push(infoChunk("INAM", options.title));
  }
  if (options.artist) {
    infoParts.push(infoChunk("IART", options.artist));
  }
  if (options.album) {
    infoParts.push(infoChunk("IPRD", options.album));
  }

  let list = Buffer.alloc(0);
  if (infoParts.length > 0) {
    const infoBody = Buffer.concat([Buffer.from("INFO", "ascii"), ...infoParts]);
    list = Buffer.alloc(8 + infoBody.length);
    list.write("LIST", 0, 4, "ascii");
    list.writeUInt32LE(infoBody.length, 4);
    infoBody.copy(list, 8);
  }

  const inner = Buffer.concat([Buffer.from("WAVE", "ascii"), fmt, dataChunk, list]);
  const riff = Buffer.alloc(8 + inner.length);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(inner.length, 4);
  inner.copy(riff, 8);
  return riff;
}

export async function writeSineWav(
  filePath: string,
  options: WavFixtureOptions = {},
): Promise<void> {
  await writeFile(filePath, buildSineWav(options));
}

export type LevelStepWavOptions = {
  sampleRate?: number;
  /** Total duration; default 60 000 ms. */
  durationMs?: number;
  /** Source-time position of the level step. */
  boundaryMs: number;
  /** Signed level change across the boundary in LU (negative = drop,
   * positive = rise) — the local discontinuity the render checks must
   * catch even when whole-track summaries look benign. */
  stepLu: number;
  frequencyHz?: number;
  /** Linear peak amplitude of the LOUDER side, 0..1. Default 0.5. */
  peakAmplitude?: number;
};

/**
 * L00 incident fixture (19 October loudness investigation): a steady
 * carrier whose level steps by exactly `stepLu` LU at `boundaryMs` — the
 * measured-handover shape of the reported -6.5 LU drop and the +4.5 LU
 * opener rise, as generated audio. A short (~50 ms) linear ramp joins the
 * two levels so the step is a level change, not a click; endpoint windows
 * 10 s on either side exclude it entirely. Whole-track integrated
 * summaries average both sides and can pass legacy whole-track gates:
 * that is precisely the defect class this fixture exists to expose.
 */
export function buildLevelStepWav(options: LevelStepWavOptions): Buffer {
  const sampleRate = options.sampleRate ?? 44_100;
  const durationMs = options.durationMs ?? 60_000;
  const frequencyHz = options.frequencyHz ?? 440;
  const peak = Math.min(1, Math.max(0.0001, options.peakAmplitude ?? 0.5));
  const ratio = Math.pow(10, options.stepLu / 20);
  // The louder side sits at `peak`; the other side follows the exact LU ratio.
  const firstAmplitude = options.stepLu <= 0 ? peak : peak / ratio;
  const secondAmplitude = options.stepLu <= 0 ? peak * ratio : peak;
  const boundaryFrames = Math.max(0, Math.round((sampleRate * options.boundaryMs) / 1000));
  const frameCount = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const rampFrames = Math.round(sampleRate * 0.05);
  const data = Buffer.alloc(frameCount * 2);
  for (let i = 0; i < frameCount; i += 1) {
    const sample = Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate);
    let amplitude: number;
    if (i < boundaryFrames - rampFrames) {
      amplitude = firstAmplitude;
    } else if (i > boundaryFrames + rampFrames) {
      amplitude = secondAmplitude;
    } else {
      const t = rampFrames === 0 ? 1 : (i - (boundaryFrames - rampFrames)) / (2 * rampFrames);
      amplitude = firstAmplitude + (secondAmplitude - firstAmplitude) * t;
    }
    // Taper the outer 5 ms so windowed measurements are not edge-gated.
    const edge = Math.min(1, i / (sampleRate * 0.005), (frameCount - 1 - i) / (sampleRate * 0.005));
    data.writeInt16LE(
      Math.round(Math.max(-1, Math.min(1, sample * amplitude * edge)) * 32000),
      i * 2,
    );
  }

  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, 4, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * 2, 16);
  fmt.writeUInt16LE(2, 20);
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

/** Untagged deterministic musical fixture: DnB pulse, bass and an A-minor chord. */
export function buildDnbFixtureWav(variant = 0, bars = 128): Buffer {
  const sampleRate = 22050;
  const beatSeconds = 60 / 174;
  const durationSeconds = bars * 4 * beatSeconds;
  const count = Math.round(durationSeconds * sampleRate);
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    const beat = Math.floor(t / beatSeconds);
    const phase = t - beat * beatSeconds;
    const bar = Math.floor(beat / 4);
    const body = bar >= 16 && bar < bars - 16;
    const kick =
      Math.sin(2 * Math.PI * (60 * phase + 1.5 * (1 - Math.exp(-phase * 60)))) *
      Math.exp(-phase * 32) *
      (beat % 4 === 0 ? 0.65 : 0.4);
    const click =
      phase < 0.006 ? Math.sin(2 * Math.PI * 2000 * phase) * (1 - phase / 0.006) * 0.65 : 0;
    const chord = [220, 261.625565, 329.627557].reduce(
      (sum, f, n) => sum + Math.sin(2 * Math.PI * f * t + variant * 0.11) * (n ? 0.055 : 0.09),
      0,
    );
    const bass = Math.sin(2 * Math.PI * 55 * t) * (body ? 0.18 : 0.04);
    const envelope = Math.min(1, t * 20, (durationSeconds - t) * 20);
    const sample = envelope * ((kick + click) * (body ? 0.75 : 0.5) + chord + bass);
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 30000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
