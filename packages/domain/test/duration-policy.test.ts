import { describe, expect, it } from "vitest";

import {
  ENERGY_ARC_PRESETS,
  durationQualityWindowMs,
  durationToleranceMs,
} from "../src/constants.ts";

describe("W4.5 scaled duration tolerances and W4.4 energy arc presets", () => {
  it("scales durationToleranceMs to 30 s (15 min), 45 s (30 min), and 90 s (60+ min)", () => {
    expect(durationToleranceMs(5 * 60_000)).toBe(30_000);
    expect(durationToleranceMs(15 * 60_000)).toBe(30_000);
    expect(durationToleranceMs(30 * 60_000)).toBe(45_000);
    expect(durationToleranceMs(60 * 60_000)).toBe(90_000);
    expect(durationToleranceMs(120 * 60_000)).toBe(90_000);
  });

  it("scales durationQualityWindowMs to 75 s (15 min), 150 s (30 min), and 300 s (60+ min)", () => {
    expect(durationQualityWindowMs(5 * 60_000)).toBe(60_000);
    expect(durationQualityWindowMs(15 * 60_000)).toBe(75_000);
    expect(durationQualityWindowMs(30 * 60_000)).toBe(150_000);
    expect(durationQualityWindowMs(60 * 60_000)).toBe(300_000);
    expect(durationQualityWindowMs(120 * 60_000)).toBe(300_000);
  });

  it("exposes named energy arc presets for CLI --energy", () => {
    expect(Object.keys(ENERGY_ARC_PRESETS).sort()).toEqual(["build", "peak", "steady", "wave"]);
    for (const arc of Object.values(ENERGY_ARC_PRESETS)) {
      expect(arc.length).toBeGreaterThanOrEqual(2);
      expect(arc[0].atFraction).toBe(0);
      expect(arc[arc.length - 1]!.atFraction).toBe(1);
    }
  });
});
