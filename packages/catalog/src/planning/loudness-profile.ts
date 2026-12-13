import {
  outputToSourceMs,
  windowShortTermLoudness,
  isValidShortTermLufs,
  type ResolvedJoinLoudness,
  type SetPlanEntry,
  type TimeIndexedLoudness,
} from "@dnb-crate/domain";

import { evaluateJoinLevelStepLu } from "../render/check-metrics.ts";

/**
 * L03 (19 October loudness investigation): ONE resolved loudness profile
 * per join, computed from the SAME placed plan geometry the renderer
 * uses. The incident's planned whole-track step read -5.0 LU while the
 * actual local handover measured -6.5 LU; whole-track summaries can rank
 * candidates but can never prove local acceptance. This module maps the
 * shared join/rate geometry to the five source regions that actually
 * play, summarizes the stored time-indexed series over exactly those
 * intervals, and predicts the endpoint/body checks L00 gates and L05
 * will measure on the rendered master.
 *
 * All coordinates are the PLACED source coordinates stored on plan
 * entries (the alignment transform is already baked in by
 * buildEntries/applyAlignmentOffset, same as the manifest contract in
 * render/check-metrics.ts); recorded onset offsets are provenance and
 * are deliberately not re-applied.
 */

/** L03: bump when the region math or prediction rules change. */
export const LOUDNESS_PROFILE_POLICY_VERSION = 2;

/** Use the placed overlap clock, like render:check. Most briefs have no
 * global target BPM; that doesn't mean every overlap runs at 174. */
export function placedJoinGeometry(
  outgoing: SetPlanEntry,
  incoming: SetPlanEntry,
  fallbackBarMs: number | null,
) {
  const overlapMs = outgoing.transitionToNext?.durationMs ?? 0;
  const bars = outgoing.transitionToNext?.parameters.barCount;
  const barMs =
    typeof bars === "number" && bars > 0 && overlapMs > 0
      ? overlapMs / bars
      : (fallbackBarMs ?? (4 * 60_000) / 174);
  return {
    outgoing,
    incoming,
    overlapMs,
    barMs,
    incomingNextOverlapMs: incoming.transitionToNext?.durationMs ?? 0,
  };
}

/** L05 anchor rule: aim for 8 bars of clean material per side... */
export const PROFILE_SOLO_BARS_AIM = 8;
/** ...and require at least 4 usable bars for a sufficient verdict. */
export const PROFILE_SOLO_BARS_MIN = 4;
/** Predicted overlap excursions beyond the endpoint envelope by more
 * than this (for at least a bar) are the blend-hole/swell class L05
 * screens on the rendered output. */
export const PROFILE_OVERLAP_EXCURSION_LU = 3;

export type LoudnessRegion = { startMs: number; endMs: number };

export type JoinLoudnessRegions = {
  /** Outgoing deck alone, immediately before the overlap. */
  outgoingSolo: LoudnessRegion;
  /** Outgoing deck's source interval under the blend. */
  outgoingOverlap: LoudnessRegion;
  /** Incoming deck's source interval under the blend. */
  incomingOverlap: LoudnessRegion;
  /** Incoming deck alone, immediately after the outgoing deck is gone. */
  incomingSolo: LoudnessRegion;
  /** The subsequent native body: can a compensated intro blast later? */
  incomingBody: LoudnessRegion;
};

export type ProfileDeck = {
  sourceStartMs: number;
  sourceEndMs: number;
  playbackRate: number;
};

/**
 * Map one join's placed plan geometry to the five source regions. The
 * overlap is an OUTPUT duration: it maps to each deck's source time
 * through that deck's rate (`outputToSourceMs`), so a 1.01x deck spends
 * 1.01x the source time under the same blend. `incomingNextOverlapMs`
 * (the incoming entry's own outgoing overlap) caps the native-body
 * window so a profile never crosses the neighboring join.
 */
export function joinLoudnessRegions(input: {
  outgoing: ProfileDeck;
  incoming: ProfileDeck;
  overlapMs: number;
  incomingNextOverlapMs?: number | null;
  barMs?: number | null;
}): JoinLoudnessRegions {
  const overlapMs = Math.max(0, input.overlapMs);
  const safeOutRate = input.outgoing.playbackRate > 0 ? input.outgoing.playbackRate : 1;
  const safeInRate = input.incoming.playbackRate > 0 ? input.incoming.playbackRate : 1;
  const barMs = input.barMs != null && input.barMs > 0 ? input.barMs : (4 * 60_000) / 174;
  const aimMs = PROFILE_SOLO_BARS_AIM * barMs;
  const outOverlapStartMs = input.outgoing.sourceEndMs - outputToSourceMs(overlapMs, safeOutRate);
  const inOverlapEndMs = input.incoming.sourceStartMs + outputToSourceMs(overlapMs, safeInRate);
  const inBodyEndCapMs =
    input.incoming.sourceEndMs -
    outputToSourceMs(Math.max(0, input.incomingNextOverlapMs ?? 0), safeInRate);
  const soloStartMs = Math.min(inBodyEndCapMs, inOverlapEndMs);
  const soloEndMs = Math.min(inBodyEndCapMs, soloStartMs + aimMs);
  const bodyStartMs = soloEndMs;
  const bodyEndMs = Math.max(bodyStartMs, inBodyEndCapMs);
  return {
    outgoingSolo: {
      startMs: Math.max(input.outgoing.sourceStartMs, outOverlapStartMs - aimMs),
      endMs: Math.max(input.outgoing.sourceStartMs, outOverlapStartMs),
    },
    outgoingOverlap: {
      startMs: Math.max(input.outgoing.sourceStartMs, outOverlapStartMs),
      endMs: input.outgoing.sourceEndMs,
    },
    incomingOverlap: {
      startMs: input.incoming.sourceStartMs,
      endMs: Math.min(input.incoming.sourceEndMs, inOverlapEndMs),
    },
    incomingSolo: {
      startMs: soloStartMs,
      endMs: soloEndMs,
    },
    incomingBody: {
      startMs: bodyStartMs,
      endMs: bodyEndMs,
    },
  };
}

export type RegionLoudness = {
  region: LoudnessRegion;
  medianLufs: number | null;
  p10Lufs: number | null;
  p90Lufs: number | null;
  coverage: number | null;
  /** True when the region is at least the 4-bar minimum length. */
  sufficientLength: boolean;
};

function readRegion(
  series: (TimeIndexedLoudness & { contentHash?: string | null }) | null,
  region: LoudnessRegion,
  barMs: number,
): RegionLoudness {
  const sufficientLength = region.endMs - region.startMs >= PROFILE_SOLO_BARS_MIN * barMs;
  if (!series) {
    return {
      region,
      medianLufs: null,
      p10Lufs: null,
      p90Lufs: null,
      coverage: null,
      sufficientLength,
    };
  }
  const read = windowShortTermLoudness(series, region);
  return {
    region,
    medianLufs: read?.medianLufs ?? null,
    p10Lufs: read?.p10Lufs ?? null,
    p90Lufs: read?.p90Lufs ?? null,
    coverage: read?.coverage ?? null,
    sufficientLength,
  };
}

export type JoinLoudnessProfile = {
  policyVersion: number;
  outgoingTrackId: string;
  incomingTrackId: string;
  regions: {
    outgoingSolo: RegionLoudness;
    outgoingOverlap: RegionLoudness;
    incomingOverlap: RegionLoudness;
    incomingSolo: RegionLoudness;
    incomingBody: RegionLoudness;
  };
  outgoingGainDb: number;
  incomingGainDb: number;
  /**
   * Predicted endpoint step across the join — the planning-side analog
   * of L00's measured gate: (incoming solo + gain) − (outgoing solo +
   * gain), both read over the ACTUAL intervals. Null when either side
   * lacks evidence (unknown stays unknown; a fallback to whole-track
   * summaries is a ranking input, never a local acceptance proof).
   */
  predictedEndpointStepLu: number | null;
  /** L00 verdict applied to the predicted endpoint step. */
  endpointVerdict: { status: "pass" | "review" | "fail" | "unmeasured"; reason: string | null };
  /**
   * Worst predicted overlap excursion outside the endpoint envelope
   * (positive = swell above, negative = hole below). Null when unknown.
   */
  predictedOverlapExcursionLu: number | null;
  /** Incoming native body vs the outgoing solo (both with gains): does
   * a matched intro hide a later blast or drop? Null when unknown. */
  predictedBodyStepLu: number | null;
  /** Gain-free, same-track: incoming native body minus incoming solo.
   * A quiet intro compensated by gain turns this into the later blast. */
  bodyBlastLu: number | null;
  /** Both solo regions meet the 4-bar minimum with >= 90% coverage. */
  sufficientEvidence: boolean;
  measurement: {
    outgoingSourceIdentity: string | null;
    incomingSourceIdentity: string | null;
    outgoingContentHash: string | null;
    incomingContentHash: string | null;
  };
  notes: string[];
};

export type ProfileSeries = (TimeIndexedLoudness & { contentHash?: string | null }) | null;

/**
 * Summarize one join's stored series over its regions and predict the
 * level checks. Pure: same geometry + same series ⇒ same profile.
 */
export function buildJoinLoudnessProfile(input: {
  outgoingTrackId: string;
  incomingTrackId: string;
  outgoing: ProfileDeck;
  incoming: ProfileDeck;
  overlapMs: number;
  incomingNextOverlapMs?: number | null;
  barMs?: number | null;
  outgoingGainDb: number;
  incomingGainDb: number;
  outgoingSeries: ProfileSeries;
  incomingSeries: ProfileSeries;
}): JoinLoudnessProfile {
  const barMs = input.barMs != null && input.barMs > 0 ? input.barMs : (4 * 60_000) / 174;
  const regions = joinLoudnessRegions(input);
  const notes: string[] = [];
  const outgoingSolo = readRegion(input.outgoingSeries, regions.outgoingSolo, barMs);
  const outgoingOverlap = readRegion(input.outgoingSeries, regions.outgoingOverlap, barMs);
  const incomingOverlap = readRegion(input.incomingSeries, regions.incomingOverlap, barMs);
  const incomingSolo = readRegion(input.incomingSeries, regions.incomingSolo, barMs);
  const incomingBody = readRegion(input.incomingSeries, regions.incomingBody, barMs);
  if (!outgoingSolo.sufficientLength) {
    notes.push("outgoing solo window below 4 bars");
  }
  if (!incomingSolo.sufficientLength) {
    notes.push("incoming solo window below 4 bars");
  }
  if (input.outgoingSeries == null) {
    notes.push("outgoing loudness series missing");
  }
  if (input.incomingSeries == null) {
    notes.push("incoming loudness series missing");
  }

  const predictedEndpointStepLu =
    outgoingSolo.medianLufs != null && incomingSolo.medianLufs != null
      ? Number(
          (
            incomingSolo.medianLufs +
            input.incomingGainDb -
            (outgoingSolo.medianLufs + input.outgoingGainDb)
          ).toFixed(2),
        )
      : null;
  const endpointVerdict = evaluateJoinLevelStepLu(predictedEndpointStepLu);

  const endpointLow =
    predictedEndpointStepLu == null
      ? null
      : Math.min(
          outgoingSolo.medianLufs! + input.outgoingGainDb,
          incomingSolo.medianLufs! + input.incomingGainDb,
        );
  const endpointHigh =
    predictedEndpointStepLu == null
      ? null
      : Math.max(
          outgoingSolo.medianLufs! + input.outgoingGainDb,
          incomingSolo.medianLufs! + input.incomingGainDb,
        );
  let predictedOverlapExcursionLu: number | null = null;
  if (endpointLow != null && endpointHigh != null) {
    let worst: number | null = null;
    for (const [region, gainDb] of [
      [outgoingOverlap, input.outgoingGainDb],
      [incomingOverlap, input.incomingGainDb],
    ] as const) {
      if (region.p90Lufs != null) {
        const swell = region.p90Lufs + gainDb - endpointHigh;
        if (swell > PROFILE_OVERLAP_EXCURSION_LU && (worst == null || swell > Math.abs(worst))) {
          worst = swell;
        }
      }
      if (region.p10Lufs != null) {
        const hole = region.p10Lufs + gainDb - endpointLow;
        if (hole < -PROFILE_OVERLAP_EXCURSION_LU && (worst == null || -hole > Math.abs(worst))) {
          worst = hole;
        }
      }
    }
    predictedOverlapExcursionLu = worst == null ? 0 : Number(worst.toFixed(2));
    if (worst != null) {
      notes.push(`predicted overlap excursion beyond ${PROFILE_OVERLAP_EXCURSION_LU} LU envelope`);
    }
  }

  const predictedBodyStepLu =
    outgoingSolo.medianLufs != null && incomingBody.medianLufs != null
      ? Number(
          (
            incomingBody.medianLufs +
            input.incomingGainDb -
            (outgoingSolo.medianLufs + input.outgoingGainDb)
          ).toFixed(2),
        )
      : null;
  const bodyBlastLu =
    incomingSolo.medianLufs != null && incomingBody.medianLufs != null
      ? Number((incomingBody.medianLufs - incomingSolo.medianLufs).toFixed(2))
      : null;

  const sufficientEvidence =
    outgoingSolo.sufficientLength &&
    incomingSolo.sufficientLength &&
    (outgoingSolo.coverage ?? 0) >= 0.9 &&
    (incomingSolo.coverage ?? 0) >= 0.9 &&
    outgoingSolo.medianLufs != null &&
    incomingSolo.medianLufs != null;

  return {
    policyVersion: LOUDNESS_PROFILE_POLICY_VERSION,
    outgoingTrackId: input.outgoingTrackId,
    incomingTrackId: input.incomingTrackId,
    regions: { outgoingSolo, outgoingOverlap, incomingOverlap, incomingSolo, incomingBody },
    outgoingGainDb: input.outgoingGainDb,
    incomingGainDb: input.incomingGainDb,
    predictedEndpointStepLu,
    endpointVerdict,
    predictedOverlapExcursionLu,
    predictedBodyStepLu,
    bodyBlastLu,
    sufficientEvidence,
    measurement: {
      outgoingSourceIdentity: input.outgoingSeries?.sourceIdentity ?? null,
      incomingSourceIdentity: input.incomingSeries?.sourceIdentity ?? null,
      outgoingContentHash: input.outgoingSeries?.contentHash ?? null,
      incomingContentHash: input.incomingSeries?.contentHash ?? null,
    },
    notes,
  };
}

/**
 * Shared L03 contract-block builder used by both timeline stamping and
 * post-solver contract synchronization so every stamped `resolvedJoin`
 * carries the exact same predicted-loudness structure. Returns null when
 * neither side has stored solo-region evidence (unknown stays unknown).
 */
export function buildResolvedJoinLoudness(
  outgoing: SetPlanEntry,
  incoming: SetPlanEntry,
  context: {
    barMs: number | null;
    outgoingSeries: ProfileSeries;
    incomingSeries: ProfileSeries;
  },
): ResolvedJoinLoudness | null {
  const transition = outgoing.transitionToNext;
  if (!transition) {
    return null;
  }
  const profile = buildJoinLoudnessProfile({
    outgoingTrackId: outgoing.trackId,
    incomingTrackId: incoming.trackId,
    ...placedJoinGeometry(outgoing, incoming, context.barMs),
    outgoingGainDb: outgoing.gainDb,
    incomingGainDb: incoming.gainDb,
    outgoingSeries: context.outgoingSeries,
    incomingSeries: context.incomingSeries,
  });
  if (
    profile.regions.outgoingSolo.medianLufs == null &&
    profile.regions.incomingSolo.medianLufs == null
  ) {
    return null;
  }
  return {
    policyVersion: profile.policyVersion,
    ungainedDifferenceLu:
      profile.regions.incomingSolo.medianLufs != null &&
      profile.regions.outgoingSolo.medianLufs != null
        ? Number(
            (
              profile.regions.incomingSolo.medianLufs - profile.regions.outgoingSolo.medianLufs
            ).toFixed(2),
          )
        : null,
    predictedEndpointStepLu: profile.predictedEndpointStepLu,
    endpointVerdict: profile.endpointVerdict,
    predictedBodyStepLu: profile.predictedBodyStepLu,
    predictedOverlapExcursionLu: profile.predictedOverlapExcursionLu,
    regions: {
      outgoingSolo:
        profile.regions.outgoingSolo.medianLufs == null
          ? null
          : {
              medianLufs: profile.regions.outgoingSolo.medianLufs,
              coverage: profile.regions.outgoingSolo.coverage ?? 0,
            },
      incomingSolo:
        profile.regions.incomingSolo.medianLufs == null
          ? null
          : {
              medianLufs: profile.regions.incomingSolo.medianLufs,
              coverage: profile.regions.incomingSolo.coverage ?? 0,
            },
    },
    measurement: profile.measurement,
  };
}

/**
 * L03 invalidation: the identity of everything a cached profile depends
 * on — window, rate, overlap, track identity, gains and the series'
 * own identity. Any edit that changes any of these changes the key;
 * profiles are recomputed rather than carried over ("recompute evidence
 * after shifts rather than carrying over old scores").
 */
export function profileIdentityKey(input: {
  barMs?: number | null;
  outgoingTrackId: string;
  incomingTrackId: string;
  outgoing: ProfileDeck;
  incoming: ProfileDeck;
  overlapMs: number;
  incomingNextOverlapMs?: number | null;
  outgoingGainDb: number;
  incomingGainDb: number;
  outgoingSeriesIdentity: string | null;
  incomingSeriesIdentity: string | null;
}): string {
  return JSON.stringify({
    v: LOUDNESS_PROFILE_POLICY_VERSION,
    barMs: input.barMs ?? null,
    out: [
      input.outgoingTrackId,
      Math.round(input.outgoing.sourceStartMs),
      Math.round(input.outgoing.sourceEndMs),
      Number(input.outgoing.playbackRate.toFixed(6)),
      input.outgoingGainDb,
      input.outgoingSeriesIdentity,
    ],
    in: [
      input.incomingTrackId,
      Math.round(input.incoming.sourceStartMs),
      Math.round(input.incoming.sourceEndMs),
      Number(input.incoming.playbackRate.toFixed(6)),
      input.incomingGainDb,
      input.incomingSeriesIdentity,
    ],
    overlapMs: Math.round(input.overlapMs),
    nextOverlapMs: Math.round(Math.max(0, input.incomingNextOverlapMs ?? 0)),
  });
}

/** Helper for tests and callers building synthetic series. */
export function constantSeries(
  lufs: number | null,
  options: {
    hopMs?: number;
    durationMs: number;
    firstFrameMs?: number;
    /** The REAL source duration when modeling a truncated series
     * (fewer frames stored than the source spans). */
    sourceDurationMs?: number;
    segments?: Array<{ fromMs: number; lufs: number | null }>;
  } = { durationMs: 0 },
): TimeIndexedLoudness & { contentHash?: string | null } {
  const hopMs = options.hopMs ?? 100;
  const frames = Math.ceil(options.durationMs / hopMs);
  const firstFrameMs = options.firstFrameMs ?? 10_000;
  const shortTermLufs: Array<number | null> = [];
  for (let i = 0; i < frames; i += 1) {
    const timeMs = firstFrameMs + i * hopMs;
    let value: number | null = lufs;
    for (const segment of options.segments ?? []) {
      if (timeMs >= segment.fromMs) {
        value = segment.lufs;
      }
    }
    shortTermLufs.push(value != null && isValidShortTermLufs(value) ? value : null);
  }
  return {
    schemaVersion: 1,
    units: "LUFS",
    hopMs,
    sourceIdentity: "test-series",
    frameCount: frames,
    shortTermLufs,
    momentaryLufs: shortTermLufs.map(() => null),
    coverage: 1,
    medianShortTermLufs: lufs,
    p10ShortTermLufs: lufs,
    p90ShortTermLufs: lufs,
    integratedLufs: lufs,
    truePeakDb: null,
    // Mid-file pass by default: none of these frames are meter warm-up.
    firstFrameMs,
    sourceDurationMs: options.sourceDurationMs ?? firstFrameMs + frames * hopMs,
    measuredAt: new Date(0).toISOString(),
  };
}
