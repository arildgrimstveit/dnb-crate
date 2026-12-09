import { isValidShortTermLufs } from "@dnb-crate/domain";
import {
  measureLoudnessSeries,
  type Ebur128SeriesFrame,
  type FfmpegBinaries,
  type ProcessRunner,
} from "@dnb-crate/audio-renderer";

import { evaluateJoinLevelStepLu } from "./check-metrics.ts";

/**
 * L05 (19 October loudness investigation): gate the ACTUAL rendered
 * output. L00's containment used two 10-second integrated windows per
 * join; this module replaces it with ONE continuous ebur128 pass over
 * the master, evaluated per join against the manifest's placed
 * geometry:
 *
 * - endpoint anchors: the outgoing solo immediately before the overlap
 *   and the incoming solo after the outgoing deck is gone (8-bar aim,
 *   4-bar minimum, 90% valid coverage; the first 3 s after a handover
 *   are skipped — the meter's trailing window still carries the blend's
 *   history);
 * - overlap trajectory: bar-aggregated short-term medians screened for
 *   excursions beyond 3 LU outside the endpoint envelope lasting at
 *   least one full bar (blend holes and swells);
 * - the incoming native body after the solo, so a compensated quiet
 *   intro cannot create a later blast.
 *
 * Verdicts reuse the L00 budget (pass ≤ 2 LU, review ≤ 3 LU, severe
 * > 3 LU); the worst of endpoint/excursion/body drives the join.
 */

/** L05: the trailing meter window — the first 3 s after a handover
 * include its history, so the post anchor starts after it. */
export const OUTPUT_TRAILING_WINDOW_MS = 3_000;
/** L05 anchor rule: aim for 8 bars of clean material per side. */
export const OUTPUT_ANCHOR_BARS_AIM = 8;
/** ...and require at least 4 usable bars with 90% valid coverage. */
export const OUTPUT_ANCHOR_BARS_MIN = 4;
export const OUTPUT_ANCHOR_MIN_COVERAGE = 0.9;
/** Overlap excursions beyond the endpoint envelope by more than this,
 * for at least one full bar, are the blend-hole/swell class. */
export const OUTPUT_OVERLAP_EXCURSION_LU = 3;

export type OutputLoudnessCurve = {
  hopMs: number;
  frames: Array<{ timeMs: number; shortTermLufs: number | null }>;
  integratedLufs: number | null;
  truePeakDb: number | null;
};

export type OutputJoinLevelGeometry = {
  /** Output-time start of the join's overlap (the cut point for
   * sequential handoffs, where overlapMs is 0). */
  overlapStartMs: number;
  /** Output-time overlap length (0 for sequential handoffs). */
  overlapMs: number;
  /** Bar length from the join's own geometry when known
   * (overlapMs / barCount), else the plan tempo. */
  barMs: number | null;
  /** Total output duration. */
  durationMs: number;
  /** Output-time end of the PREVIOUS join's overlap: the pre-anchor window
   * never crosses the preceding join. Null/omitted for join 0. */
  prevJoinOverlapEndMs?: number | null;
  /** Output-time start of the NEXT join's overlap: the post-anchor and body
   * windows never cross a neighboring join. Null when this is the last. */
  nextJoinOverlapStartMs: number | null;
};

export type AnchorReading = {
  medianLufs: number | null;
  coverage: number | null;
  windowMs: number;
  sufficient: boolean;
};

export type OutputJoinLevelCheck = {
  /** Worst-of verdict for the join under the L00 budget. */
  status: "pass" | "review" | "fail" | "unmeasured";
  reasons: string[];
  endpointStepLu: number | null;
  preAnchor: AnchorReading;
  postAnchor: AnchorReading;
  /** Worst signed bar excursion outside the endpoint envelope (positive
   * = swell, negative = hole) with the longest run's duration. Null
   * when no excursion met the one-full-bar rule or evidence is
   * missing. */
  overlapExcursion: { signedLu: number; durationMs: number } | null;
  /** Incoming native body median and its step against the post anchor
   * (same deck): a compensated quiet intro becomes a later blast here.
   * Null when there is no measurable body window. */
  body: { medianLufs: number; stepLu: number; windowMs: number } | null;
  barMsUsed: number;
};

function medianFrameValues(
  curve: OutputLoudnessCurve,
  window: { startMs: number; endMs: number },
): { medianLufs: number | null; coverage: number | null } {
  const { hopMs, frames } = curve;
  const values: number[] = [];
  for (const frame of frames) {
    if (frame.timeMs < window.startMs || frame.timeMs >= window.endMs) {
      continue;
    }
    if (isValidShortTermLufs(frame.shortTermLufs)) {
      values.push(frame.shortTermLufs);
    }
  }
  const requested = Math.max(
    0,
    Math.ceil(window.endMs / hopMs) - Math.ceil(window.startMs / hopMs),
  );
  if (values.length === 0 || requested === 0) {
    return { medianLufs: null, coverage: requested === 0 ? null : 0 };
  }
  values.sort((a, b) => a - b);
  const median = values[Math.min(values.length - 1, Math.floor(values.length / 2))]!;
  return { medianLufs: median, coverage: Math.min(1, values.length / requested) };
}

const STATUS_RANK = { pass: 0, unmeasured: 1, review: 2, fail: 3 } as const;

function worstStatus(
  a: "pass" | "review" | "fail" | "unmeasured",
  b: "pass" | "review" | "fail" | "unmeasured",
): "pass" | "review" | "fail" | "unmeasured" {
  return STATUS_RANK[b] > STATUS_RANK[a] ? b : a;
}

/** Evaluate one join's loudness continuity from the master's continuous
 * curve. Pure: same curve + same geometry ⇒ same verdict. */
export function evaluateJoinOutputLoudness(
  curve: OutputLoudnessCurve | null,
  geometry: OutputJoinLevelGeometry,
): OutputJoinLevelCheck {
  const barMs = geometry.barMs != null && geometry.barMs > 0 ? geometry.barMs : (4 * 60_000) / 174;
  const aimMs = OUTPUT_ANCHOR_BARS_AIM * barMs;
  const minMs = OUTPUT_ANCHOR_BARS_MIN * barMs;
  const overlapEndMs = geometry.overlapStartMs + geometry.overlapMs;
  const reasons: string[] = [];

  const prevBoundaryMs = Math.max(0, geometry.prevJoinOverlapEndMs ?? 0);
  const nextBoundaryMs = Math.min(
    geometry.durationMs,
    geometry.nextJoinOverlapStartMs ?? Number.POSITIVE_INFINITY,
  );
  const preEndMs = Math.max(prevBoundaryMs, geometry.overlapStartMs);
  const preWindow = {
    startMs: Math.max(prevBoundaryMs, preEndMs - aimMs),
    endMs: preEndMs,
  };
  const postStartMs = Math.min(nextBoundaryMs, overlapEndMs + OUTPUT_TRAILING_WINDOW_MS);
  const postWindow = {
    startMs: postStartMs,
    endMs: Math.min(nextBoundaryMs, postStartMs + aimMs),
  };
  const readAnchor = (
    window: { startMs: number; endMs: number },
    label: string,
    availableMs: number,
  ): AnchorReading => {
    const windowMs = Math.max(0, window.endMs - window.startMs);
    if (!curve || curve.frames.length === 0) {
      reasons.push(`${label} anchor unmeasured: no loudness curve for the output`);
      return { medianLufs: null, coverage: null, windowMs, sufficient: false };
    }
    const read = medianFrameValues(curve, window);
    // L05 anchor rule: aim for 8 bars, require 4 — a window bounded by
    // the START/END of the mix or a neighboring join is complete knowledge
    // of what plays, but MUST still span at least one full bar; anything
    // shorter is an honestly unmeasurable anchor.
    const requiredMs = Math.max(barMs, Math.min(minMs, availableMs));
    const sufficient = windowMs >= requiredMs && (read.coverage ?? 0) >= OUTPUT_ANCHOR_MIN_COVERAGE;
    if (read.medianLufs == null) {
      reasons.push(`${label} anchor unmeasured: no valid short-term frames in the window`);
    } else if (!sufficient && windowMs < requiredMs) {
      reasons.push(
        `${label} anchor shorter than the ${OUTPUT_ANCHOR_BARS_MIN}-bar aim (${Math.round(windowMs)} ms; the mix provides ${Math.round(availableMs)} ms of clean material)`,
      );
    } else if ((read.coverage ?? 0) < OUTPUT_ANCHOR_MIN_COVERAGE) {
      reasons.push(
        `${label} anchor coverage ${((read.coverage ?? 0) * 100).toFixed(0)}% below ${OUTPUT_ANCHOR_MIN_COVERAGE * 100}%`,
      );
    }
    return { ...read, windowMs, sufficient };
  };
  const preAvailableMs = Math.max(0, preEndMs - prevBoundaryMs);
  const postAvailableMs = Math.max(0, nextBoundaryMs - postStartMs);
  const preAnchor = readAnchor(preWindow, "outgoing", preAvailableMs);
  const postAnchor = readAnchor(postWindow, "incoming", postAvailableMs);

  const check: OutputJoinLevelCheck = {
    status: "unmeasured",
    reasons,
    endpointStepLu: null,
    preAnchor,
    postAnchor,
    overlapExcursion: null,
    body: null,
    barMsUsed: barMs,
  };

  if (preAnchor.medianLufs == null || postAnchor.medianLufs == null) {
    check.status = "unmeasured";
    return check;
  }
  const endpointStepLu = Number((postAnchor.medianLufs - preAnchor.medianLufs).toFixed(2));
  check.endpointStepLu = endpointStepLu;
  const endpoint = evaluateJoinLevelStepLu(endpointStepLu);
  if (endpoint.reason) {
    reasons.push(endpoint.reason);
  }
  let status = endpoint.status;
  if (!preAnchor.sufficient || !postAnchor.sufficient) {
    // Anchors with values but insufficient material stay measurable but
    // cannot clear verification on their own.
    status = worstStatus(status, "unmeasured");
  }

  // Overlap trajectory: bar-aggregated medians against the endpoint
  // envelope. Only FULL bars count; excursions must last >= 1 bar.
  const envelopeLow = Math.min(preAnchor.medianLufs, postAnchor.medianLufs);
  const envelopeHigh = Math.max(preAnchor.medianLufs, postAnchor.medianLufs);
  if (curve && geometry.overlapMs >= barMs) {
    type ExcursionRun = { startBar: number; sign: number; magnitudeLu: number };
    type BestRun = { bars: number; sign: number; magnitudeLu: number };
    // Holder object: assignments inside the closure stay visible to the
    // post-loop read (TS control flow cannot track closure writes to a
    // bare let that starts null).
    const best = { run: null as BestRun | null };
    let currentRun: ExcursionRun | null = null;
    const closeRun = (endBar: number) => {
      if (currentRun && currentRun.sign !== 0) {
        const bars = endBar - currentRun.startBar;
        if (best.run == null || bars > best.run.bars) {
          best.run = {
            bars,
            sign: currentRun.sign,
            magnitudeLu: currentRun.magnitudeLu,
          };
        }
      }
      currentRun = null;
    };
    const barCount = Math.floor(geometry.overlapMs / barMs);
    for (let bar = 0; bar < barCount; bar += 1) {
      const barWindow = {
        startMs: geometry.overlapStartMs + bar * barMs,
        endMs: geometry.overlapStartMs + (bar + 1) * barMs,
      };
      const read = medianFrameValues(curve, barWindow);
      const median = read.medianLufs;
      let sign = 0;
      let magnitudeLu = 0;
      if (median != null) {
        if (median > envelopeHigh + OUTPUT_OVERLAP_EXCURSION_LU) {
          sign = 1;
          magnitudeLu = median - envelopeHigh;
        } else if (median < envelopeLow - OUTPUT_OVERLAP_EXCURSION_LU) {
          sign = -1;
          magnitudeLu = envelopeLow - median;
        }
      }
      if (sign === 0) {
        closeRun(bar);
      } else if (currentRun && currentRun.sign === sign) {
        currentRun.magnitudeLu = Math.max(currentRun.magnitudeLu, magnitudeLu);
      } else {
        closeRun(bar);
        currentRun = { startBar: bar, sign, magnitudeLu };
      }
    }
    closeRun(barCount);
    const bestRun = best.run;
    if (bestRun != null && bestRun.bars >= 1) {
      const signedLu = Number((bestRun.sign * bestRun.magnitudeLu).toFixed(2));
      check.overlapExcursion = {
        signedLu,
        durationMs: Math.round(bestRun.bars * barMs),
      };
      reasons.push(
        `overlap ${bestRun.sign > 0 ? "swell" : "hole"} beyond ${OUTPUT_OVERLAP_EXCURSION_LU} LU outside the endpoint envelope for ${Math.round(bestRun.bars * barMs)} ms`,
      );
      status = worstStatus(status, "review");
    }
  }

  // Incoming native body: after the post anchor, capped by the next
  // join's overlap and the output end.
  const bodyStart = postWindow.endMs;
  const bodyEnd = Math.min(
    geometry.durationMs,
    bodyStart + aimMs,
    geometry.nextJoinOverlapStartMs ?? Number.POSITIVE_INFINITY,
  );
  if (curve && bodyEnd - bodyStart >= minMs) {
    const read = medianFrameValues(curve, { startMs: bodyStart, endMs: bodyEnd });
    if (read.medianLufs != null) {
      const stepLu = Number((read.medianLufs - postAnchor.medianLufs).toFixed(2));
      check.body = {
        medianLufs: read.medianLufs,
        stepLu,
        windowMs: Math.round(bodyEnd - bodyStart),
      };
      const bodyVerdict = evaluateJoinLevelStepLu(stepLu);
      if (bodyVerdict.reason) {
        reasons.push(`incoming body: ${bodyVerdict.reason}`);
      }
      status = worstStatus(status, bodyVerdict.status);
    }
  }
  check.status = status;
  return check;
}

/** One continuous ebur128 pass over a rendered file: the per-100 ms
 * short-term curve plus the integrated/peak summary, streamed (no
 * truncated stderr, no per-window meter resets). */
export async function measureOutputLoudnessCurve(
  runner: ProcessRunner,
  binaries: FfmpegBinaries,
  filePath: string,
  abortSignal?: AbortSignal,
): Promise<OutputLoudnessCurve | null> {
  const series = await measureLoudnessSeries(runner, binaries, filePath, abortSignal);
  if (series.frames.length === 0) {
    return null;
  }
  return {
    hopMs: series.hopMs,
    frames: series.frames.map((frame: Ebur128SeriesFrame) => ({
      timeMs: frame.timeMs,
      shortTermLufs: frame.shortTermLufs,
    })),
    integratedLufs: series.integratedLufs,
    truePeakDb: series.truePeakDb,
  };
}

/** Bar length for a join from its own geometry: the transition's bar
 * count divides the overlap exactly; otherwise the join's output-time
 * BPM (the plan tempo — playbackRate already maps source BPMs into
 * output time, so no further scaling applies). */
export function outputBarMs(input: {
  overlapMs: number;
  barCount: number | null;
  bpm: number | null;
  playbackRate: number;
}): number | null {
  if (input.barCount != null && input.barCount > 0 && input.overlapMs > 0) {
    return input.overlapMs / input.barCount;
  }
  const bpm = input.bpm != null && input.bpm > 0 ? input.bpm : 174;
  return (4 * 60_000) / bpm;
}
