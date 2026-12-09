import type { GridPhaseInterval } from "@dnb-crate/domain";

const INTERVAL_BARS = 8;
const DISAGREE_MARGIN = 1.25;
const DISAGREE_MIN_MS = 20;
const DISAGREE_MAX_MS = 110;
const MIN_ENERGY_RATIO = 0.25;
const MIN_BEATS_IN_WINDOW = 4;

function interpolateOnset(onset: number[], frame: number): number {
  const lo = Math.floor(frame);
  if (lo < 0 || lo >= onset.length) return 0;
  const hi = Math.min(onset.length - 1, lo + 1);
  const frac = frame - lo;
  return (onset[lo] ?? 0) * (1 - frac) + (onset[hi] ?? 0) * frac;
}

/**
 * W2.2 (DSP 3.14): contiguous 8-bar local timing confidence scan across the
 * whole track on the kick+snare backbone envelope. Keeps the exact calibrated
 * rules of `gridPhaseDiagnostics` (decisive >1.25x win over stored grid at
 * sub-beat offsets 20..110 ms = `disagree`; sufficient backbone energy
 * without decisive offset = `agree`; sparse/quiet intervals = `insufficient`).
 */
export function scanGridPhaseIntervals(
  phaseEnvelope: number[],
  hopMs: number,
  beatTimesMs: number[],
  bpm: number,
  durationMs: number,
): GridPhaseInterval[] {
  if (beatTimesMs.length < 8 || phaseEnvelope.length === 0 || !(bpm > 0) || !(durationMs > 0)) {
    return [];
  }
  const periodMs = 60_000 / bpm;
  const windowMs = INTERVAL_BARS * 4 * periodMs;
  let globalSum = 0;
  for (let i = 0; i < phaseEnvelope.length; i += 1) {
    globalSum += phaseEnvelope[i] ?? 0;
  }
  const globalMean = phaseEnvelope.length > 0 ? globalSum / phaseEnvelope.length : 0;
  const energyFloor = globalMean * MIN_ENERGY_RATIO;
  const intervals: GridPhaseInterval[] = [];

  for (let startMs = 0; startMs < durationMs; startMs += windowMs) {
    const endMs = Math.min(durationMs, startMs + windowMs);
    const spanMs = endMs - startMs;
    if (spanMs < periodMs * 4) break;
    const fromF = Math.max(0, Math.floor(startMs / hopMs));
    const toF = Math.min(phaseEnvelope.length, Math.floor(endMs / hopMs));
    const frameCount = Math.max(0, toF - fromF);
    let energySum = 0;
    for (let f = fromF; f < toF; f += 1) {
      energySum += phaseEnvelope[f] ?? 0;
    }
    const avgEnergy = frameCount > 0 ? energySum / frameCount : 0;
    let beatsInWindow = 0;
    let firstBeat: number | null = null;
    for (const b of beatTimesMs) {
      if (b >= startMs && b < endMs) {
        if (firstBeat == null) firstBeat = b;
        beatsInWindow += 1;
      }
    }
    if (
      avgEnergy <= 0 ||
      avgEnergy < energyFloor ||
      beatsInWindow < MIN_BEATS_IN_WINDOW ||
      firstBeat == null
    ) {
      intervals.push({
        startMs: Math.round(startMs),
        endMs: Math.round(endMs),
        offsetMs: 0,
        margin: 0,
        energy: Number(avgEnergy.toFixed(4)),
        state: "insufficient",
      });
      continue;
    }
    let bestOff = 0;
    let bestScore = -Infinity;
    for (let off = 0; off < periodMs; off += hopMs / 2) {
      let score = 0;
      let n = 0;
      for (let tMs = off; tMs < spanMs; tMs += periodMs) {
        score += interpolateOnset(phaseEnvelope, (startMs + tMs) / hopMs);
        n += 1;
      }
      const s = n === 0 ? 0 : score / n;
      if (s > bestScore) {
        bestScore = s;
        bestOff = off;
      }
    }
    const storedPhase = (((firstBeat - startMs) % periodMs) + periodMs) % periodMs;
    let storedScore = 0;
    let storedN = 0;
    for (let tMs = storedPhase; tMs < spanMs; tMs += periodMs) {
      storedScore += interpolateOnset(phaseEnvelope, (startMs + tMs) / hopMs);
      storedN += 1;
    }
    storedScore = storedN === 0 ? 0 : storedScore / storedN;
    let signedOffset = bestOff - storedPhase;
    if (signedOffset > periodMs / 2) signedOffset -= periodMs;
    if (signedOffset < -periodMs / 2) signedOffset += periodMs;
    const margin = storedScore > 1e-9 ? bestScore / storedScore : bestScore > 0 ? 99 : 0;
    const absOff = Math.abs(signedOffset);
    const disagree =
      bestScore > storedScore * DISAGREE_MARGIN &&
      absOff > DISAGREE_MIN_MS &&
      absOff <= DISAGREE_MAX_MS;
    intervals.push({
      startMs: Math.round(startMs),
      endMs: Math.round(endMs),
      offsetMs: Number(signedOffset.toFixed(1)),
      margin: Number(Math.min(99, margin).toFixed(3)),
      energy: Number(avgEnergy.toFixed(4)),
      state: disagree ? "disagree" : "agree",
    });
  }
  return intervals;
}
