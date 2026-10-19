import { describe, expect, it } from "vitest";

import { windowShortTermLoudness } from "@dnb-crate/domain";

import {
  LOUDNESS_PROFILE_POLICY_VERSION,
  buildJoinLoudnessProfile,
  constantSeries,
  joinLoudnessRegions,
  profileIdentityKey,
} from "../src/planning/loudness-profile.ts";

/** 174 BPM bar length; the default when no bpm is supplied. */
const BAR_MS = (4 * 60_000) / 174;
const DURATION_MS = 300_000;

/**
 * The incident shape (19 October investigation): the outgoing deck's
 * LOCAL tail is unusually loud while the incoming deck's post-overlap
 * region is quiet — whole-track summaries average both away.
 */
const incidentOutgoing = constantSeries(null, {
  durationMs: DURATION_MS,
  segments: [
    { fromMs: 0, lufs: -9.5 },
    // Local loud tail (Feel Love Again's unusually loud outgoing
    // material) covering the played window's last ~2 minutes: pre-join
    // median ~-4.7 LUFS.
    { fromMs: 180_000, lufs: -4.7 },
  ],
});
const incidentIncoming = constantSeries(null, {
  durationMs: DURATION_MS,
  segments: [
    // Quiet local material around the handover (~-8.0 LUFS), hotter
    // later body.
    { fromMs: 0, lufs: -8.0 },
    { fromMs: 90_000, lufs: -6.5 },
  ],
});

function incidentProfile(overrides: Partial<Parameters<typeof buildJoinLoudnessProfile>[0]> = {}) {
  return buildJoinLoudnessProfile({
    outgoingTrackId: "feel-love-again",
    incomingTrackId: "love-you-so",
    outgoing: { sourceStartMs: 60_000, sourceEndMs: 240_000, playbackRate: 1 },
    incoming: { sourceStartMs: 30_000, sourceEndMs: 210_000, playbackRate: 1 },
    overlapMs: 44_138,
    outgoingGainDb: -0.1,
    incomingGainDb: -3.3,
    outgoingSeries: incidentOutgoing,
    incomingSeries: incidentIncoming,
    ...overrides,
  });
}

describe("L03 join loudness regions", () => {
  it("maps the five regions from placed geometry", () => {
    const regions = joinLoudnessRegions({
      outgoing: { sourceStartMs: 60_000, sourceEndMs: 240_000, playbackRate: 1 },
      incoming: { sourceStartMs: 30_000, sourceEndMs: 210_000, playbackRate: 1 },
      overlapMs: 44_138,
    });
    const outOverlapStart = 240_000 - 44_138;
    expect(regions.outgoingOverlap).toEqual({ startMs: outOverlapStart, endMs: 240_000 });
    expect(regions.outgoingSolo.endMs).toBe(outOverlapStart);
    expect(regions.outgoingSolo.startMs).toBe(outOverlapStart - 8 * BAR_MS);
    const inOverlapEnd = 30_000 + 44_138;
    expect(regions.incomingOverlap).toEqual({ startMs: 30_000, endMs: inOverlapEnd });
    expect(regions.incomingSolo).toEqual({
      startMs: inOverlapEnd,
      endMs: inOverlapEnd + 8 * BAR_MS,
    });
    expect(regions.incomingBody.startMs).toBe(inOverlapEnd + 8 * BAR_MS);
  });

  it("maps a 1.01x overlap with a native-rate body correctly", () => {
    // The overlap is an OUTPUT duration: a deck at rate 1.01 spends 1.01x
    // the source time under the same blend.
    const regions = joinLoudnessRegions({
      outgoing: { sourceStartMs: 0, sourceEndMs: 200_000, playbackRate: 1.01 },
      incoming: { sourceStartMs: 0, sourceEndMs: 200_000, playbackRate: 1 },
      overlapMs: 20_000,
    });
    expect(regions.outgoingOverlap.startMs).toBeCloseTo(200_000 - 20_000 * 1.01, 0);
    expect(regions.incomingOverlap.endMs).toBeCloseTo(20_000, 6);
  });

  it("caps the native body at the neighboring join's overlap", () => {
    const regions = joinLoudnessRegions({
      outgoing: { sourceStartMs: 0, sourceEndMs: 200_000, playbackRate: 1 },
      incoming: { sourceStartMs: 0, sourceEndMs: 200_000, playbackRate: 1 },
      overlapMs: 20_000,
      incomingNextOverlapMs: 30_000,
    });
    expect(regions.incomingBody.endMs).toBe(200_000 - 30_000);
  });

  it("is computed from PLACED coordinates - a recorded onset offset is provenance", () => {
    // A nonzero baked alignment offset lives in the placed starts; the
    // region math reads the placed values directly and never re-applies
    // an offset (same contract as placedIncomingOverlapStartMs).
    const base = joinLoudnessRegions({
      outgoing: { sourceStartMs: 5_000, sourceEndMs: 205_000, playbackRate: 1 },
      incoming: { sourceStartMs: 343, sourceEndMs: 203_343, playbackRate: 1 },
      overlapMs: 20_000,
    });
    expect(base.incomingOverlap.startMs).toBe(343);
    expect(base.outgoingOverlap.endMs).toBe(205_000);
  });
});

describe("L03 join loudness profiles", () => {
  it("exposes the incident's local mismatch before any render", () => {
    const profile = incidentProfile();
    // Whole-track summaries of these series average ~-9.5/-8.0 → a
    // planned step near -5.0 LU that passed the old gate. The profile
    // reads the actual intervals:
    //   outgoing solo ≈ -4.7, incoming solo ≈ -8.0
    //   step = (-8.0 - 3.3) - (-4.7 - 0.1) = -6.5 LU — severe.
    expect(profile.regions.outgoingSolo.medianLufs).toBeCloseTo(-4.7, 1);
    expect(profile.regions.incomingSolo.medianLufs).toBeCloseTo(-8.0, 1);
    expect(profile.predictedEndpointStepLu).toBeCloseTo(-6.5, 1);
    expect(profile.endpointVerdict.status).toBe("fail");
    expect(profile.endpointVerdict.reason).toMatch(/severe/);
    expect(profile.sufficientEvidence).toBe(true);
    expect(profile.policyVersion).toBe(LOUDNESS_PROFILE_POLICY_VERSION);
  });

  it("flags a compensated quiet intro followed by a too-loud body", () => {
    const profile = incidentProfile();
    // Body (-6.5) vs incoming solo (-8.0): +1.5 LU same-track blast
    // waiting after the handover.
    expect(profile.bodyBlastLu).toBeCloseTo(1.5, 1);
    expect(profile.predictedBodyStepLu).toBeCloseTo(-6.5 + 1.5, 1);
  });

  it("reads a hot outgoing tail, not the whole-track average", () => {
    // Whole-track median of the outgoing series is -9.5 (the majority
    // of the file); the profile's endpoint input is the LOCAL tail
    // (-4.7). The 4.8 LU difference is exactly what the whole-track
    // planned gate could not see in the incident.
    const wholeTrack = windowShortTermLoudness(incidentOutgoing, {
      startMs: 0,
      endMs: DURATION_MS,
    });
    expect(wholeTrack!.medianLufs).toBeCloseTo(-9.5, 1);
    const profile = incidentProfile();
    expect(profile.regions.outgoingSolo.medianLufs!).toBeCloseTo(-4.7, 1);
  });

  it("marks insufficient evidence when there is no clean solo body", () => {
    // A tiny incoming entry: the solo window collapses below 4 bars.
    const profile = incidentProfile({
      incoming: { sourceStartMs: 30_000, sourceEndMs: 36_000, playbackRate: 1 },
    });
    expect(profile.regions.incomingSolo.sufficientLength).toBe(false);
    expect(profile.sufficientEvidence).toBe(false);
    expect(profile.notes.join(" ")).toMatch(/below 4 bars/);
    // With so little post-overlap material the prediction stays measured
    // but flagged — never silently complete.
  });

  it("reports truncated series coverage honestly", () => {
    // One second of stored data at the start of the solo region of a
    // 300 s source: the read covers ~9 of ~110 requested frames — a
    // truncated series can never read as complete.
    const truncated = constantSeries(-8, {
      durationMs: 1_000,
      firstFrameMs: 74_138,
      sourceDurationMs: DURATION_MS,
    });
    const profile = incidentProfile({
      incomingSeries: truncated,
    });
    expect(profile.regions.incomingSolo.medianLufs).toBeCloseTo(-8, 5);
    expect(profile.regions.incomingSolo.coverage!).toBeLessThan(0.2);
    expect(profile.sufficientEvidence).toBe(false);
  });

  it("keeps unknown evidence unknown (whole-track summaries cannot prove acceptance)", () => {
    const profile = incidentProfile({ outgoingSeries: null });
    expect(profile.predictedEndpointStepLu).toBeNull();
    expect(profile.endpointVerdict.status).toBe("unmeasured");
    expect(profile.endpointVerdict.reason).toMatch(/process failure/);
    expect(profile.notes.join(" ")).toMatch(/outgoing loudness series missing/);
  });

  it("predicts overlap holes against the endpoint envelope", () => {
    // A deep mid-overlap dip on the incoming deck: p10 far below both
    // endpoints → predicted hole.
    const withHole = constantSeries(null, {
      durationMs: DURATION_MS,
      segments: [
        { fromMs: 0, lufs: -8.0 },
        { fromMs: 35_000, lufs: -18.0 }, // inside the blend region
        { fromMs: 60_000, lufs: -8.0 },
      ],
    });
    const profile = incidentProfile({ incomingSeries: withHole });
    expect(profile.predictedOverlapExcursionLu!).toBeLessThan(-3);
    expect(profile.notes.join(" ")).toMatch(/overlap excursion/);
    // The incident pair's clean overlaps read zero excursion.
    expect(incidentProfile().predictedOverlapExcursionLu).toBe(0);
  });
});

describe("L03 profile invalidation", () => {
  const base = {
    outgoingTrackId: "a",
    incomingTrackId: "b",
    outgoing: { sourceStartMs: 60_000, sourceEndMs: 240_000, playbackRate: 1 },
    incoming: { sourceStartMs: 30_000, sourceEndMs: 210_000, playbackRate: 1 },
    overlapMs: 44_138,
    outgoingGainDb: -0.1,
    incomingGainDb: -3.3,
    outgoingSeriesIdentity: "ebur128@7",
    incomingSeriesIdentity: "ebur128@7",
  };

  it("changes on window, rate, track, gain and series-identity edits", () => {
    const original = profileIdentityKey(base);
    expect(profileIdentityKey(base)).toBe(original); // stable
    expect(
      profileIdentityKey({
        ...base,
        outgoing: { ...base.outgoing, sourceEndMs: 239_000 },
      }),
    ).not.toBe(original); // window edit
    expect(
      profileIdentityKey({
        ...base,
        incoming: { ...base.incoming, playbackRate: 174 / 178 },
      }),
    ).not.toBe(original); // rate edit
    expect(profileIdentityKey({ ...base, overlapMs: 32_000 })).not.toBe(original);
    expect(profileIdentityKey({ ...base, incomingTrackId: "c" })).not.toBe(original);
    expect(profileIdentityKey({ ...base, incomingGainDb: -1.5 })).not.toBe(original);
    expect(profileIdentityKey({ ...base, incomingSeriesIdentity: "ebur128@8" })).not.toBe(original); // fresh measurement
    expect(profileIdentityKey({ ...base, incomingNextOverlapMs: 20_000 })).not.toBe(original); // neighbor geometry moved the body cap
  });
});
