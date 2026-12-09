import type {
  CreateSetPlanResult,
  PlanQualityReport,
  SetPlanEntry,
  SetPlanV1,
  Track,
  ValidationIssue,
} from "@dnb-crate/domain";
import {
  DomainError,
  LEVEL_MATCH_GAIN_MAX_DB,
  LEVEL_MATCH_GAIN_MIN_DB,
  LEVEL_MATCH_GAIN_POLICY_VERSION,
  LOUDNESS_STEP_VERIFY_BUDGET_LU,
  RENDER_CHECK_LEVEL_STEP_FAIL_LU,
  assertPlaybackRate,
} from "@dnb-crate/domain";
import type { SetPlanRepository, StoredSetPlan } from "../set-plan-repository.ts";
import type { TrackRepository } from "../repository.ts";
import { buildEntries, type TimelineAnalysis } from "../planning/timeline.ts";
import { validateSetPlan } from "../planning/validate.ts";
import type { RecipeRecallLookup } from "../planning/recall.ts";
import type { ProfileSeries } from "../planning/loudness-profile.ts";

/** What the plan editor needs from the owning service. CatalogService
 * satisfies this structurally (the members are internal-public). */
export type PlanEditingService = {
  requirePlan(setPlanId: string): StoredSetPlan;
  requireTrack(trackId: string): Track;
  toTimeline(track: Track): TimelineAnalysis | null;
  recipeLookupFor(plan: SetPlanV1): RecipeRecallLookup;
  audioEndMsByTrackId(): Map<string, number>;
  effectiveEnergyByTrackId(): Map<string, number>;
  keyConfidenceByTrackId(): Map<string, number>;
  firstDropStartMsByTrackId(): Map<string, number>;
  /** L04: re-solve the whole chain's derived gains after a rebuild. */
  applySequenceGainsToPlanEntries(
    entries: ReadonlyArray<SetPlanEntry>,
    targetBpm: number | null,
  ): SetPlanEntry[];
  /** L03: stored loudness series lookup for contract profile freezes. */
  loudnessSeriesFor(trackId: string): ProfileSeries | null;
  qualityFor(
    plan: SetPlanV1,
    options: {
      validation: ReturnType<typeof validateSetPlan>;
      partial?: boolean;
      partialReasons?: string[];
    },
  ): PlanQualityReport;
  repository: TrackRepository;
  setPlans: SetPlanRepository;
};

export type UpdateSetPlanInput = {
  setPlanId: string;
  name?: string;
  replaceTrack?: { entryId: string; trackId: string };
  setTrim?: { entryId: string; sourceStartMs: number; sourceEndMs: number };
  setTransition?: {
    entryId: string;
    type: "crossfade" | "phrase_mix" | "bass_swap";
    durationMs: number;
    outgoingCuePointId?: string | null;
    incomingCuePointId?: string | null;
    parameters?: Record<string, number | string | boolean>;
  };
  setPlaybackRate?: { entryId: string; playbackRate: number };
  /** L01: pin one entry's gain as a deliberate user decision. The pin is
   * bound to the entry's track, survives every rebuild verbatim, and is
   * validated for bounds; peak feasibility and neighbor level steps are
   * reported as warnings (a pinned infeasible plan reports the actual
   * conflict instead of silently clamping). */
  setGain?: { entryId: string; gainDb: number };
  /** L01: remove a deliberate gain pin; the gain re-derives from the
   * current level-match policy on rebuild. */
  clearGain?: { entryId: string };
  applyTransition?: {
    entryId: string;
    type: "crossfade" | "phrase_mix" | "bass_swap";
    durationMs: number;
    outgoingCuePointId?: string | null;
    incomingCuePointId?: string | null;
    outgoingPlaybackRate: number;
    incomingPlaybackRate: number;
    outgoingSourceStartMs: number;
    outgoingSourceEndMs: number;
    incomingSourceStartMs: number;
    incomingSourceEndMs: number;
    parameters?: Record<string, number | string | boolean>;
  };
  moveEntry?: { entryId: string; toOrder: number };
};

/**
 * Recorded grid alignment is provenance for the windows it was measured on.
 * When join geometry moves (window trim, transition type/duration, playback
 * rate), these pins go stale but the renderer still applies them verbatim
 * for stored recipe joins (2026-10 listening sessions: stale offsets
 * surfaced as audible flams). Dropping the keys lets render time re-derive
 * the alignment for the new geometry; the reason records which edit kind
 * invalidated it.
 *
 * Q03: the stamped resolved-join contract (and any recorded unresolved
 * outcome) describes the SAME frozen coordinates - it is stripped with the
 * pins so an edited join cannot render a stale contract.
 */
const ALIGNMENT_PIN_KEYS = [
  "downbeatOffsetMs",
  "alignmentPeriodMs",
  "alignmentMode",
  "onsetLockBeats",
  "resolvedJoin",
  "joinResolution",
] as const;

type PlanEntryTransition = StoredSetPlan["plan"]["entries"][number]["transitionToNext"];

function stripAlignmentPins(transition: PlanEntryTransition, reason = "window-edited"): void {
  if (!transition) {
    return;
  }
  let touched = false;
  for (const key of ALIGNMENT_PIN_KEYS) {
    if (key in transition.parameters) {
      const { [key]: _removed, ...rest } = transition.parameters as Record<string, unknown>;
      transition.parameters = rest as typeof transition.parameters;
      touched = true;
    }
  }
  if (touched) {
    transition.parameters.alignmentInvalidated = reason;
  }
}

/** L01: the resolved-join contract records the gain decision for its
 * outgoing deck. A gain edit (setGain/clearGain) makes that record stale —
 * strip the contract (NOT the alignment pins, which are timing
 * provenance and remain valid) so it cannot disagree with the entry. */
const JOIN_CONTRACT_KEYS = ["resolvedJoin", "joinResolution"] as const;

function stripJoinContract(transition: PlanEntryTransition, reason = "gain-edited"): void {
  if (!transition) {
    return;
  }
  let touched = false;
  for (const key of JOIN_CONTRACT_KEYS) {
    if (key in transition.parameters) {
      const { [key]: _removed, ...rest } = transition.parameters as Record<string, unknown>;
      transition.parameters = rest as typeof transition.parameters;
      touched = true;
    }
  }
  if (touched) {
    transition.parameters.gainInvalidated = reason;
  }
}

/**
 * L01 validation warnings for gain decisions after a rebuild: a pinned
 * gain that is infeasible against the source's true peak, and neighbor
 * planned level steps outside the loudness-continuity budget. These
 * REPORT the actual conflict — a pinned infeasible plan is not silently
 * clamped (that is the whole point of a pin), but the editor must say
 * what the pin costs.
 */
export function gainConflictWarnings(
  entries: SetPlanEntry[],
  analysisByTrackId: Map<
    string,
    {
      bodyShortTermLufs?: number | null;
      integratedLufs?: number | null;
      truePeakDb?: number | null;
    }
  >,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const entry of entries) {
    if (entry.gainSource !== "pinned") {
      continue;
    }
    const analysis = analysisByTrackId.get(entry.trackId);
    const truePeakDb = analysis?.truePeakDb;
    if (truePeakDb != null && Number.isFinite(truePeakDb) && entry.gainDb + truePeakDb > 0) {
      issues.push({
        code: "PINNED_GAIN_PEAK_CONFLICT",
        entryId: entry.id,
        trackId: entry.trackId,
        message:
          `Pinned gain ${entry.gainDb} dB pushes the source true peak ${truePeakDb} dBTP to ` +
          `${(entry.gainDb + truePeakDb).toFixed(2)} dBFS — above the boost ceiling. The master ` +
          `limiter or a shared-gain correction must absorb this; the pin is kept, the conflict is reported.`,
      });
    }
  }
  for (let i = 0; i + 1 < entries.length; i += 1) {
    const outgoing = entries[i]!;
    const incoming = entries[i + 1]!;
    const outLufs =
      analysisByTrackId.get(outgoing.trackId)?.bodyShortTermLufs ??
      analysisByTrackId.get(outgoing.trackId)?.integratedLufs ??
      null;
    const inLufs =
      analysisByTrackId.get(incoming.trackId)?.bodyShortTermLufs ??
      analysisByTrackId.get(incoming.trackId)?.integratedLufs ??
      null;
    if (outLufs == null || inLufs == null) {
      continue;
    }
    const step = inLufs + incoming.gainDb - (outLufs + outgoing.gainDb);
    const magnitude = Math.abs(step);
    if (magnitude > RENDER_CHECK_LEVEL_STEP_FAIL_LU) {
      issues.push({
        code: "PINNED_GAIN_STEP_CONFLICT",
        entryId: outgoing.id,
        trackId: incoming.trackId,
        message:
          `Planned level step ${step > 0 ? "+" : ""}${step.toFixed(2)} LU at join ${i} exceeds even the ` +
          `legacy whole-track gate (${RENDER_CHECK_LEVEL_STEP_FAIL_LU} LU) — gains or track choice must change.`,
      });
    } else if (magnitude > LOUDNESS_STEP_VERIFY_BUDGET_LU) {
      issues.push({
        code: "PINNED_GAIN_STEP_REVIEW",
        entryId: outgoing.id,
        trackId: incoming.trackId,
        message:
          `Planned level step ${step > 0 ? "+" : ""}${step.toFixed(2)} LU at join ${i} exceeds the ` +
          `${LOUDNESS_STEP_VERIFY_BUDGET_LU} LU loudness-continuity budget — the measured check (L00) ` +
          `will block verification unless the render measures better than this plan suggests.`,
      });
    }
  }
  return issues;
}

export function applySetPlanUpdate(
  service: PlanEditingService,
  input: UpdateSetPlanInput,
): CreateSetPlanResult {
  const stored = service.requirePlan(input.setPlanId);
  const entries = [...stored.plan.entries].sort((a, b) => a.order - b.order);
  // Original adjacencies, captured before any mutation applies (F7).
  const originalSorted = [...stored.plan.entries].sort((a, b) => a.order - b.order);
  const originalNextByEntryId = new Map<string, string | null>();
  for (let i = 0; i < originalSorted.length; i += 1) {
    originalNextByEntryId.set(
      originalSorted[i]!.id,
      i + 1 < originalSorted.length ? originalSorted[i + 1]!.trackId : null,
    );
  }
  // S3: pairs changed by replacement, recorded before transitions clear.
  const replacedPairs: string[] = [];
  if (input.replaceTrack) {
    const entry = entries.find((item) => item.id === input.replaceTrack!.entryId);
    if (!entry) {
      throw new DomainError("INVALID_SET_PLAN", `No entry ${input.replaceTrack.entryId}`);
    }
    const track = service.requireTrack(input.replaceTrack.trackId);
    // Same-track replacement is a no-op: nothing is invalidated, no edited
    // marker, no diff churn (S3).
    if (entry.trackId !== track.id) {
      const index = entries.indexOf(entry);
      // S3: record the replaced adjacency BEFORE the transitions are
      // cleared, so the persisted explanation carries an honest edited
      // marker with the changed pairs (the changed-joins loop below skips
      // nulled transitions and previously lost the replacement entirely).
      replacedPairs.push(
        `${index > 0 ? `${entries[index - 1]!.trackId}->${entry.trackId}` : entry.trackId}=>${
          index + 1 < entries.length ? `${track.id}->${entries[index + 1]!.trackId}` : track.id
        }`,
      );
      if (index > 0) {
        entries[index - 1] = { ...entries[index - 1]!, transitionToNext: null };
      }
      if (index + 1 < entries.length) {
        const next = { ...entries[index + 1]! };
        delete (next as { sourceStartMs?: number }).sourceStartMs;
        entries[index + 1] = next;
      }
      entries[index] = {
        id: entry.id,
        trackId: track.id,
        order: entry.order,
        timelineStartMs: entry.timelineStartMs,
        // S3: rate 1 is a PLACEHOLDER, not authority — buildEntries
        // re-derives it from the new pair's targets (and propagates the
        // chain) because this entry carries no pin and its adjacency
        // stamps are gone.
        playbackRate: 1,
        // L01: the gain placeholder carries NO provenance, so buildEntries
        // derives a fresh gain for the NEW track. The replaced track's
        // gain — derived OR pinned — never survives onto a different
        // source (the incident: Feel Love Again inherited Delete's
        // -0.1 dB despite a +1.9 dBTP peak wanting -1.9 dB).
        gainDb: 0,
        transitionToNext: null,
      } as (typeof entries)[number];
    }
  }
  if (input.setTrim) {
    const entry = entries.find((item) => item.id === input.setTrim!.entryId);
    if (!entry) {
      throw new DomainError("INVALID_SET_PLAN", `No entry ${input.setTrim.entryId}`);
    }
    const startChanged = entry.sourceStartMs !== input.setTrim.sourceStartMs;
    const endChanged = entry.sourceEndMs !== input.setTrim.sourceEndMs;
    entry.sourceStartMs = input.setTrim.sourceStartMs;
    entry.sourceEndMs = input.setTrim.sourceEndMs;
    if (startChanged || endChanged) {
      // A moved window invalidates the recorded grid alignment on both sides
      // of the entry. The renderer honors pinned offsets verbatim for stored
      // recipe joins, so a stale pin becomes an audible flam (2026-10
      // listening sessions); dropping the pins lets render time re-derive.
      stripAlignmentPins(entry.transitionToNext);
      const index = entries.indexOf(entry);
      if (index > 0) {
        stripAlignmentPins(entries[index - 1]!.transitionToNext);
      }
    }
  }
  if (input.setTransition) {
    const entry = entries.find((item) => item.id === input.setTransition!.entryId);
    if (!entry) {
      throw new DomainError("INVALID_SET_PLAN", `No entry ${input.setTransition.entryId}`);
    }
    if (entry.transitionToNext === null) {
      throw new DomainError("INVALID_SET_PLAN", "The last entry has no transition to next");
    }
    // S1: a type or duration change moves the join's geometry — the recorded
    // grid alignment is provenance for the OLD overlap and must not survive
    // verbatim (stale pins become audible flams). No-op edits keep the
    // resolved state.
    const geometryChanged =
      entry.transitionToNext.type !== input.setTransition.type ||
      entry.transitionToNext.durationMs !== input.setTransition.durationMs;
    if (geometryChanged) {
      stripAlignmentPins(entry.transitionToNext, "transition-edited");
    }
    entry.transitionToNext = {
      ...entry.transitionToNext,
      type: input.setTransition.type,
      durationMs: input.setTransition.durationMs,
      outgoingCuePointId:
        input.setTransition.outgoingCuePointId !== undefined
          ? input.setTransition.outgoingCuePointId
          : entry.transitionToNext.outgoingCuePointId,
      incomingCuePointId:
        input.setTransition.incomingCuePointId !== undefined
          ? input.setTransition.incomingCuePointId
          : entry.transitionToNext.incomingCuePointId,
      parameters: input.setTransition.parameters ?? entry.transitionToNext.parameters,
    };
  }
  if (input.setPlaybackRate) {
    const entry = entries.find((item) => item.id === input.setPlaybackRate!.entryId);
    if (!entry) {
      throw new DomainError("INVALID_SET_PLAN", `No entry ${input.setPlaybackRate.entryId}`);
    }
    assertPlaybackRate(input.setPlaybackRate.playbackRate, { allowExcessive: true });
    if (entry.playbackRate !== input.setPlaybackRate.playbackRate) {
      stripAlignmentPins(entry.transitionToNext, "rate-edited");
      const index = entries.indexOf(entry);
      if (index > 0) {
        stripAlignmentPins(entries[index - 1]!.transitionToNext, "rate-edited");
      }
    }
    // S3: an explicit rate edit is an intentional PIN — it survives every
    // later rebuild verbatim, unlike derived chain rates.
    entry.playbackRate = input.setPlaybackRate.playbackRate;
    entry.rateSource = "pinned";
  }
  if (input.setGain) {
    const entry = entries.find((item) => item.id === input.setGain!.entryId);
    if (!entry) {
      throw new DomainError("INVALID_SET_PLAN", `No entry ${input.setGain.entryId}`);
    }
    const gain = input.setGain.gainDb;
    if (!Number.isFinite(gain)) {
      throw new DomainError(
        "INVALID_SET_PLAN",
        `setGain requires a finite gain, received ${String(input.setGain.gainDb)}`,
      );
    }
    if (gain < LEVEL_MATCH_GAIN_MIN_DB || gain > LEVEL_MATCH_GAIN_MAX_DB) {
      throw new DomainError(
        "INVALID_SET_PLAN",
        `setGain ${gain} dB is outside the level-match gain bounds ` +
          `[${LEVEL_MATCH_GAIN_MIN_DB}, +${LEVEL_MATCH_GAIN_MAX_DB}] dB`,
      );
    }
    entry.gainDb = Number(gain.toFixed(2));
    // L01: a pin is bound to this track's identity and the current policy
    // version; it survives rebuilds verbatim from here on.
    entry.gainSource = "pinned";
    entry.gainTrackId = entry.trackId;
    entry.gainPolicy = LEVEL_MATCH_GAIN_POLICY_VERSION;
    // The stamped resolved-join contract of this entry's outgoing
    // transition records the OLD gain — strip it so the contract cannot
    // disagree with the entry (L01: one resolved value everywhere). The
    // alignment pins are timing provenance and stay.
    stripJoinContract(entry.transitionToNext, "gain-edited");
  }
  if (input.clearGain) {
    const entry = entries.find((item) => item.id === input.clearGain!.entryId);
    if (!entry) {
      throw new DomainError("INVALID_SET_PLAN", `No entry ${input.clearGain.entryId}`);
    }
    delete entry.gainSource;
    delete entry.gainTrackId;
    delete entry.gainPolicy;
    // buildEntries re-derives the gain (no prior pin means derived).
    stripJoinContract(entry.transitionToNext, "gain-edited");
  }
  if (input.applyTransition) {
    const index = entries.findIndex((item) => item.id === input.applyTransition!.entryId);
    if (index < 0 || index >= entries.length - 1) {
      throw new DomainError(
        "INVALID_SET_PLAN",
        `No transition from entry ${input.applyTransition.entryId}`,
      );
    }
    const outgoing = entries[index]!;
    const incoming = entries[index + 1]!;
    if (outgoing.transitionToNext === null) {
      throw new DomainError("INVALID_SET_PLAN", "The last entry has no transition to next");
    }
    assertPlaybackRate(input.applyTransition.outgoingPlaybackRate, { allowExcessive: true });
    assertPlaybackRate(input.applyTransition.incomingPlaybackRate, { allowExcessive: true });
    outgoing.sourceStartMs = Math.min(
      outgoing.sourceStartMs,
      input.applyTransition.outgoingSourceStartMs,
    );
    outgoing.sourceEndMs = input.applyTransition.outgoingSourceEndMs;
    outgoing.playbackRate = input.applyTransition.outgoingPlaybackRate;
    incoming.sourceStartMs = input.applyTransition.incomingSourceStartMs;
    if (incoming.transitionToNext === null) {
      incoming.sourceEndMs = input.applyTransition.incomingSourceEndMs;
    }
    incoming.playbackRate = input.applyTransition.incomingPlaybackRate;
    outgoing.transitionToNext = {
      ...outgoing.transitionToNext,
      type: input.applyTransition.type,
      durationMs: input.applyTransition.durationMs,
      outgoingCuePointId:
        input.applyTransition.outgoingCuePointId !== undefined
          ? input.applyTransition.outgoingCuePointId
          : outgoing.transitionToNext.outgoingCuePointId,
      incomingCuePointId:
        input.applyTransition.incomingCuePointId !== undefined
          ? input.applyTransition.incomingCuePointId
          : outgoing.transitionToNext.incomingCuePointId,
      parameters: input.applyTransition.parameters ?? outgoing.transitionToNext.parameters,
    };
    // T4 (12 October review): the applied transition is JOINTLY RESOLVED for
    // exactly this ordered pair - its rates and windows are authority, not a
    // replacement placeholder. Caller-supplied parameter objects commonly
    // lack the internal incomingTrackId stamp, which made the S3 rate
    // preservation treat the incoming rate as untrusted and re-derived it to
    // 1 on the next rebuild while the chooser branch (kept transition) never
    // re-ran. Stamp the pair identity here so rebuilds trust the applied
    // geometry; an intentional user rate pin still wins via rateSource.
    const applied = outgoing.transitionToNext;
    if (typeof applied.parameters.incomingTrackId !== "string") {
      applied.parameters = {
        ...applied.parameters,
        incomingTrackId: incoming.trackId,
      };
    }
    if (input.applyTransition.parameters === undefined) {
      // Caller moved windows without specifying alignment; carried-over pins
      // describe the OLD windows and the renderer applies them verbatim.
      stripAlignmentPins(outgoing.transitionToNext);
    }
  }
  if (input.moveEntry) {
    const from = entries.findIndex((item) => item.id === input.moveEntry!.entryId);
    if (from < 0) {
      throw new DomainError("INVALID_SET_PLAN", `No entry ${input.moveEntry.entryId}`);
    }
    const [moved] = entries.splice(from, 1);
    const to = Math.min(input.moveEntry.toOrder, entries.length);
    entries.splice(to, 0, moved!);
  }
  // F7 (repository review 2026-10-08): a transition belongs to an ordered
  // PAIR, not just its outgoing track. After any structural edit, drop
  // transitions whose incoming side changed so buildEntries replans them
  // for the new neighbor with fresh cues/automation — carrying A→B's
  // parameters onto A→C keeps B-specific settings on the wrong pair.
  // Adjacencies whose pair is unchanged keep their (possibly approved)
  // treatments. Chain-tempo rates stay as stored; downstream re-derivation
  // on early-pair changes remains deliberate follow-up work.
  const changedJoins: string[] = [...replacedPairs];
  for (let i = 0; i < entries.length - 1; i += 1) {
    const entry = entries[i]!;
    const next = entries[i + 1]!;
    if (!entry.transitionToNext) {
      continue;
    }
    const originalNext = originalNextByEntryId.get(entry.id) ?? null;
    const recorded = entry.transitionToNext.parameters.incomingTrackId;
    const pairChanged = originalNext !== next.trackId;
    if (typeof recorded === "string" && recorded === next.trackId) {
      // The transition was explicitly created for exactly this pair.
      continue;
    }
    if (pairChanged || (typeof recorded === "string" && recorded !== next.trackId)) {
      const previousLabel =
        typeof originalNext === "string" ? `${entry.trackId}->${originalNext}` : entry.trackId;
      changedJoins.push(`${previousLabel}=>${next.trackId}`);
      entry.transitionToNext = null;
    }
  }
  const tracksById = new Map(service.repository.listAll().map((track) => [track.id, track]));
  const orderedTracks = entries.map((entry) => {
    const track = tracksById.get(entry.trackId);
    if (!track) {
      throw new DomainError("TRACK_NOT_FOUND", `Track ${entry.trackId} is missing`);
    }
    return track;
  });
  const seriesCache = new Map<string, ReturnType<PlanEditingService["loudnessSeriesFor"]>>();
  const cachedSeries = (trackId: string) => {
    if (seriesCache.has(trackId)) {
      return seriesCache.get(trackId) ?? null;
    }
    const loaded = service.loudnessSeriesFor(trackId);
    seriesCache.set(trackId, loaded);
    return loaded;
  };
  const rebuilt = service.applySequenceGainsToPlanEntries(
    buildEntries(
      orderedTracks.map((track) => ({ ...track, analysis: service.toTimeline(track) })),
      undefined,
      new Map(entries.map((entry) => [entry.trackId, entry])),
      {
        targetBpm: stored.plan.targetBpm,
        recall: service.recipeLookupFor(stored.plan),
        loudnessSeries: cachedSeries,
      },
    ),
    stored.plan.targetBpm,
  );
  const plan: SetPlanV1 = {
    ...stored.plan,
    name: input.name ?? stored.plan.name,
    entries: rebuilt,
    updatedAt: new Date().toISOString(),
  };
  const validation = validateSetPlan(plan, tracksById, {
    audioEndMsByTrackId: service.audioEndMsByTrackId(),
    effectiveEnergyByTrackId: service.effectiveEnergyByTrackId(),
    keyConfidenceByTrackId: service.keyConfidenceByTrackId(),
    firstDropStartMsByTrackId: service.firstDropStartMsByTrackId(),
  });
  if (!validation.valid) {
    throw new DomainError(
      "INVALID_SET_PLAN",
      validation.errors.map((issue) => issue.message).join("; "),
      {
        details: { errors: validation.errors },
      },
    );
  }
  // L01: report pinned-gain conflicts (peak feasibility, neighbor level
  // steps) as warnings — a pinned infeasible plan reports the actual
  // conflict instead of silently clamping the pin.
  validation.warnings.push(
    ...gainConflictWarnings(
      rebuilt,
      new Map(
        orderedTracks.map((track) => [
          track.id,
          (service.toTimeline(track) ?? {}) as {
            bodyShortTermLufs?: number | null;
            integratedLufs?: number | null;
            truePeakDb?: number | null;
          },
        ]),
      ),
    ),
  );
  const saved = service.setPlans.save(
    plan,
    stored.seed,
    changedJoins.length > 0
      ? {
          ...stored.explanation,
          // F7: the rankings below describe the pre-edit selection. Changed
          // adjacencies were replanned, so the stored rationale may no
          // longer match the rebuilt plan.
          edited: { at: new Date().toISOString(), changedJoins },
        }
      : stored.explanation,
  );
  const quality = service.qualityFor(saved.plan, { validation, partial: false });
  return {
    plan: saved.plan,
    explanation: saved.explanation,
    validation: { ...validation, quality },
    partial: quality.partial,
    quality,
  };
}

export function cloneSetPlanInto(
  service: PlanEditingService,
  input: { setPlanId: string; name: string; replan?: boolean },
): CreateSetPlanResult {
  const stored = service.requirePlan(input.setPlanId);
  const tracksById = new Map(service.repository.listAll().map((track) => [track.id, track]));
  const ordered = [...stored.plan.entries].sort((a, b) => a.order - b.order);
  const orderedTracks = ordered.map((entry) => {
    const track = tracksById.get(entry.trackId);
    if (!track) {
      throw new DomainError("TRACK_NOT_FOUND", `Track ${entry.trackId} is missing`);
    }
    return track;
  });
  const now = new Date().toISOString();
  const entries = input.replan
    ? service.applySequenceGainsToPlanEntries(
        buildEntries(
          orderedTracks.map((track) => ({ ...track, analysis: service.toTimeline(track) })),
          undefined,
          new Map(
            ordered
              .filter((entry) => entry.gainSource === "pinned")
              .map((entry) => [
                entry.trackId,
                {
                  gainDb: entry.gainDb,
                  gainSource: "pinned" as const,
                  gainTrackId: entry.gainTrackId ?? entry.trackId,
                  gainPolicy: entry.gainPolicy ?? LEVEL_MATCH_GAIN_POLICY_VERSION,
                },
              ]),
          ),
          {
            dropAnchored: true,
            targetBpm: stored.plan.targetBpm,
            recall: service.recipeLookupFor(stored.plan),
            loudnessSeries: (trackId: string) => service.loudnessSeriesFor(trackId),
          },
        ),
        stored.plan.targetBpm,
      )
    : ordered.map((entry) => ({
        ...entry,
        id: crypto.randomUUID(),
        transitionToNext: entry.transitionToNext
          ? { ...entry.transitionToNext, id: crypto.randomUUID() }
          : null,
      }));
  const plan: SetPlanV1 = {
    ...stored.plan,
    id: crypto.randomUUID(),
    name: input.name,
    entries,
    createdAt: now,
    updatedAt: now,
  };
  const validation = validateSetPlan(plan, tracksById, {
    audioEndMsByTrackId: service.audioEndMsByTrackId(),
    effectiveEnergyByTrackId: service.effectiveEnergyByTrackId(),
    keyConfidenceByTrackId: service.keyConfidenceByTrackId(),
    firstDropStartMsByTrackId: service.firstDropStartMsByTrackId(),
  });
  const saved = service.setPlans.save(plan, stored.seed, stored.explanation);
  const quality = service.qualityFor(saved.plan, { validation, partial: false });
  return {
    plan: saved.plan,
    explanation: saved.explanation,
    validation: { ...validation, quality },
    partial: quality.partial,
    quality,
  };
}
