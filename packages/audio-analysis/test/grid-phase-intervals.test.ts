import { describe, expect, it } from "vitest";

import { scanGridPhaseIntervals } from "../src/grid-phase-intervals.ts";

describe("W2.2 scanGridPhaseIntervals (DSP 3.14)", () => {
  it("flags a local 60 ms phase drift only in bars 64-96 and agrees elsewhere", () => {
    const bpm = 174;
    const beatMs = 60_000 / bpm;
    const barMs = beatMs * 4;
    const hopMs = 10;
    const totalBars = 128;
    const durationMs = Math.round(totalBars * barMs);
    const frames = Math.ceil(durationMs / hopMs);
    const envelope = new Array<number>(frames).fill(0.01);
    const beatTimesMs: number[] = [];

    for (let beat = 0; beat < totalBars * 4; beat += 1) {
      const bar = Math.floor(beat / 4);
      const gridTimeMs = beat * beatMs;
      beatTimesMs.push(gridTimeMs);
      // Audio drifts +60 ms ONLY inside bars 64..96; everywhere else it sits on grid.
      const audioTimeMs = bar >= 64 && bar < 96 ? gridTimeMs + 60 : gridTimeMs;
      const centerFrame = Math.round(audioTimeMs / hopMs);
      for (let d = -1; d <= 1; d += 1) {
        const idx = centerFrame + d;
        if (idx >= 0 && idx < frames) {
          envelope[idx] = d === 0 ? 1.0 : 0.4;
        }
      }
    }

    const intervals = scanGridPhaseIntervals(envelope, hopMs, beatTimesMs, bpm, durationMs);
    expect(intervals.length).toBeGreaterThanOrEqual(15);

    const driftStartMs = 64 * barMs;
    const driftEndMs = 96 * barMs;
    const drifted = intervals.filter(
      (iv) => iv.startMs >= driftStartMs - 10 && iv.endMs <= driftEndMs + 10,
    );
    const clean = intervals.filter(
      (iv) => iv.endMs <= driftStartMs - 10 || iv.startMs >= driftEndMs + 10,
    );

    expect(drifted.length).toBeGreaterThanOrEqual(3);
    for (const iv of drifted) {
      expect(iv.state).toBe("disagree");
      expect(Math.abs(iv.offsetMs)).toBeGreaterThan(40);
      expect(Math.abs(iv.offsetMs)).toBeLessThan(80);
    }
    expect(clean.length).toBeGreaterThanOrEqual(8);
    for (const iv of clean) {
      expect(iv.state).toBe("agree");
    }
  });

  it("marks silent/sparse intervals as insufficient instead of guessing agree", () => {
    const bpm = 174;
    const beatMs = 60_000 / bpm;
    const barMs = beatMs * 4;
    const hopMs = 10;
    const totalBars = 32;
    const durationMs = Math.round(totalBars * barMs);
    const frames = Math.ceil(durationMs / hopMs);
    const envelope = new Array<number>(frames).fill(0);
    const beatTimesMs: number[] = [];

    for (let beat = 0; beat < totalBars * 4; beat += 1) {
      const bar = Math.floor(beat / 4);
      const t = beat * beatMs;
      beatTimesMs.push(t);
      // Silent breakdown in bars 8..16
      if (bar >= 8 && bar < 16) continue;
      const idx = Math.round(t / hopMs);
      if (idx >= 0 && idx < frames) envelope[idx] = 1.0;
    }

    const intervals = scanGridPhaseIntervals(envelope, hopMs, beatTimesMs, bpm, durationMs);
    const breakdown = intervals.find(
      (iv) => iv.startMs >= 8 * barMs - 50 && iv.endMs <= 16 * barMs + 50,
    );
    expect(breakdown).toBeDefined();
    expect(breakdown!.state).toBe("insufficient");
  });
});
