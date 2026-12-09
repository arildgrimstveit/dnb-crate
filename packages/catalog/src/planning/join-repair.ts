import {
  REPAIR_MAX_ALTERNATIVES_PER_JOIN,
  RENDER_CHECK_RESIDUAL_FAIL_MS,
  harmonicRelation,
  isConservativeHarmonic,
  isJoinPinned,
  orderedRemediesFor,
  phraseDurationMs,
  recordingFamilyKeyFrom,
  type PlanningConstraints,
  type RepairDiagnosisClass,
  type RepairRemedyKind,
  type SetPlanEntry,
  type SetPlanV1,
} from "@dnb-crate/domain";

import type { CatalogService } from "../service.ts";
import {
  COMBINED_OVERLAP_EXCURSION_LU,
  effectiveLowHandoverFrac,
  predictCombinedOverlapExcursionLu,
  selectBestJoinCandidate,
} from "./join-candidates.ts";
import { buildJoinLoudnessProfile } from "./loudness-profile.ts";
import { artistKey } from "./shared.ts";
import { buildEntries } from "./timeline.ts";

/**
 * Pre-screen a saved plan's joins against stored loudness curves BEFORE
 * spending a preview or full render. Unknown curves abstain (never a fake
 * rejection on synthetic fixtures); known curves must pass both the endpoint
 * step budget and the 2-band combined overlap excursion envelope.
 */
export function preScreenPlanJoinLoudness(
  service: CatalogService,
  plan: SetPlanV1,
  joinOrders: readonly number[],
): { ok: true } | { ok: false; reason: string } {
  const entries = [...plan.entries].sort((a, b) => a.order - b.order);
  const barMs =
    plan.targetBpm != null && plan.targetBpm > 0
      ? (4 * 60_000) / plan.targetBpm
      : (4 * 60_000) / 174;
  for (const order of joinOrders) {
    const outgoing = entries[order];
    const incoming = entries[order + 1];
    const transition = outgoing?.transitionToNext;
    if (!outgoing || !incoming || !transition) continue;
    const outSeries = service.loudnessSeriesFor(outgoing.trackId);
    const inSeries = service.loudnessSeriesFor(incoming.trackId);
    if (!outSeries || !inSeries) continue;
    const profile = buildJoinLoudnessProfile({
      outgoingTrackId: outgoing.trackId,
      incomingTrackId: incoming.trackId,
      outgoing: {
        sourceStartMs: outgoing.sourceStartMs,
        sourceEndMs: outgoing.sourceEndMs,
        playbackRate: outgoing.playbackRate,
      },
      incoming: {
        sourceStartMs: incoming.sourceStartMs,
        sourceEndMs: incoming.sourceEndMs,
        playbackRate: incoming.playbackRate,
      },
      overlapMs: transition.durationMs,
      incomingNextOverlapMs: incoming.transitionToNext?.durationMs ?? 0,
      barMs,
      outgoingGainDb: outgoing.gainDb,
      incomingGainDb: incoming.gainDb,
      outgoingSeries: outSeries,
      incomingSeries: inSeries,
    });
    if (
      profile.endpointVerdict.status !== "unmeasured" &&
      profile.endpointVerdict.status !== "pass"
    ) {
      return {
        ok: false,
        reason: `join ${order} predicts endpoint step ${profile.predictedEndpointStepLu} LU (${profile.endpointVerdict.status})`,
      };
    }
    if (transition.type === "phrase_mix" || transition.type === "bass_swap") {
      const barCount =
        typeof transition.parameters.barCount === "number" && transition.parameters.barCount >= 1
          ? Math.round(transition.parameters.barCount)
          : Math.max(1, Math.round(transition.durationMs / barMs));
      const lowHandoverFrac = effectiveLowHandoverFrac({
        barCount,
        phraseShape:
          transition.parameters.phraseShape === "complementary" ||
          transition.parameters.phraseShape === "sequential" ||
          transition.parameters.phraseShape === "landing"
            ? transition.parameters.phraseShape
            : null,
        lowHandoverBar:
          typeof transition.parameters.lowHandoverBar === "number"
            ? transition.parameters.lowHandoverBar
            : null,
        mixInMs:
          typeof transition.parameters.mixInMs === "number" ? transition.parameters.mixInMs : null,
        incomingDropMs:
          typeof transition.parameters.incomingDropMs === "number"
            ? transition.parameters.incomingDropMs
            : null,
        barMs,
        transitionType: transition.type,
      });
      const exc = predictCombinedOverlapExcursionLu({
        outgoingSeries: outSeries,
        incomingSeries: inSeries,
        outgoingOverlapStartMs: profile.regions.outgoingOverlap.region.startMs,
        outgoingOverlapEndMs: profile.regions.outgoingOverlap.region.endMs,
        incomingOverlapStartMs: profile.regions.incomingOverlap.region.startMs,
        incomingOverlapEndMs: profile.regions.incomingOverlap.region.endMs,
        barCount,
        outgoingSoloLufs: profile.regions.outgoingSolo.medianLufs,
        incomingSoloLufs: profile.regions.incomingSolo.medianLufs,
        outgoingGainDb: outgoing.gainDb,
        incomingGainDb: incoming.gainDb,
        lowHandoverFrac,
      });
      if (exc != null && Math.abs(exc) > COMBINED_OVERLAP_EXCURSION_LU) {
        return {
          ok: false,
          reason: `join ${order} predicts combined overlap excursion ${exc} LU`,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Rebuild a single join on `planId` by excluding already-tried candidate keys
 * and letting `buildEntries` + `applySequenceGainsToPlanEntries` re-resolve
 * that join's full window geometry, alignment pins, `resolvedJoin` contract,
 * predicted loudness profile, and connected sequence gains intact.
 */
export function rebuildPlanWithExcludedJoinCandidate(
  service: CatalogService,
  planId: string,
  targetOrder: number,
  excludeKeys: ReadonlySet<string>,
): { plan: SetPlanV1; chosenKey: string | null } | null {
  const stored = service.setPlans.findById(planId);
  if (!stored) return null;
  const entries = [...stored.plan.entries].sort((a, b) => a.order - b.order);
  const outEntry = entries[targetOrder];
  const inEntry = entries[targetOrder + 1];
  if (!outEntry || !inEntry || !outEntry.transitionToNext) return null;
  const orderedTracks = entries.map((e) => {
    const t = service.repository.findById(e.trackId);
    if (!t) throw new Error(`Track ${e.trackId} missing`);
    return { ...t, analysis: service.toTimeline(t) };
  });
  const existing = new Map<string, Partial<SetPlanEntry>>();
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (i === targetOrder) {
      // Drop ONLY targetOrder's transition so buildEntries re-selects its
      // window candidate with excludeKeys while preserving gain/rate pins.
      existing.set(e.trackId, {
        ...e,
        transitionToNext: null,
      });
    } else {
      existing.set(e.trackId, e);
    }
  }
  const excludeCandidateKeysByPair = new Map<string, ReadonlySet<string>>([
    [`${outEntry.trackId}->${inEntry.trackId}`, excludeKeys],
  ]);
  const rebuilt = service.applySequenceGainsToPlanEntries(
    buildEntries(orderedTracks, undefined, existing, {
      targetBpm: stored.plan.targetBpm,
      recall: service.recipeLookupFor(stored.plan),
      loudnessSeries: (trackId) => service.loudnessSeriesFor(trackId),
      excludeCandidateKeysByPair,
    }),
    stored.plan.targetBpm,
  );
  const updatedPlan: SetPlanV1 = {
    ...stored.plan,
    entries: rebuilt,
    updatedAt: new Date().toISOString(),
  };
  service.setPlans.save(updatedPlan, stored.seed, stored.explanation);
  const nextChosen = rebuilt[targetOrder]?.transitionToNext?.parameters.candidateChosenKey;
  return {
    plan: updatedPlan,
    chosenKey: typeof nextChosen === "string" ? nextChosen : null,
  };
}

export type JoinRepairProposal =
  | {
      status: "proposed";
      repairedPlanId: string;
      remedy: RepairRemedyKind;
      triedKey: string;
      joinOrders: number[];
      predictedResidualsMs: Record<string, number | null>;
    }
  | {
      status: "blocked-by-pin";
      reason: string;
      nextAction: string;
    }
  | {
      status: "exhausted";
      reason: string;
    };

/**
 * W3.2: join-scoped re-resolution for automatic workflow repair.
 * Always clones the source plan (`repairedFromPlanId` recorded in explanation)
 * so the original plan stays untouched; tries remedies in W3.1 policy order
 * (next candidate -> treatment change -> compatible track replacement),
 * respecting every user pin and never repeating an already-tried context key.
 */
export async function proposeJoinRepair(
  service: CatalogService,
  input: {
    planId: string;
    diagnosis: RepairDiagnosisClass;
    failingJoinOrders: number[];
    triedKeys: ReadonlySet<string>;
    constraints?: PlanningConstraints | null;
    onlyRemedies?: ReadonlyArray<RepairRemedyKind>;
  },
): Promise<JoinRepairProposal> {
  const source = service.setPlans.findById(input.planId);
  if (!source) {
    return { status: "exhausted", reason: `plan ${input.planId} not found` };
  }
  const orders = [...new Set(input.failingJoinOrders)].sort((a, b) => a - b);
  if (orders.length === 0) {
    return { status: "exhausted", reason: "no failing joins specified" };
  }

  for (const order of orders) {
    const pin = isJoinPinned(source.plan, order, input.constraints);
    if (pin.pinned) {
      return {
        status: "blocked-by-pin",
        reason: pin.reason ?? `join ${order} is pinned`,
        nextAction:
          "Clear or adjust the user pin (required transition, recipe, or pinned rate/gain) and start a new workflow.",
      };
    }
  }

  const cloneName = `${source.plan.name} (repair ${input.triedKeys.size + 1})`;
  const tryOnFreshClone = async (
    remedy: RepairRemedyKind,
    triedKey: string,
    mutate: (cloneId: string) => void,
    affectedOrders: readonly number[] = orders,
  ): Promise<JoinRepairProposal | null> => {
    const cloned = service.cloneSetPlan({
      setPlanId: source.plan.id,
      name: cloneName,
      replan: false,
    });
    const cloneId = cloned.plan.id;
    try {
      mutate(cloneId);
      const quality = service.reportSetPlanQuality(cloneId);
      const validation = await service.validateSavedSetPlan(cloneId);
      if (!validation.valid || !validation.renderReadiness?.ready || !quality.qualityChecksPassed) {
        service.deleteSetPlan(cloneId, true);
        return null;
      }
      const repairedStored = service.setPlans.findById(cloneId);
      if (!repairedStored) return null;
      // Verify every affected join predicts a residual within gate.
      const predictedResidualsMs: Record<string, number | null> = {};
      for (const order of affectedOrders) {
        const entry = repairedStored.plan.entries[order];
        const pred = entry?.transitionToNext?.parameters.predictedResidualMs;
        const val = typeof pred === "number" ? pred : null;
        predictedResidualsMs[String(order)] = val;
        if (val != null && Math.abs(val) > RENDER_CHECK_RESIDUAL_FAIL_MS) {
          service.deleteSetPlan(cloneId, true);
          return null;
        }
      }
      // For loudness continuity repairs, also verify that every affected join
      // passes stored-series endpoint & 2-band combined overlap pre-screening.
      if (input.diagnosis === "LOUDNESS_CONTINUITY") {
        const loudCheck = preScreenPlanJoinLoudness(service, repairedStored.plan, affectedOrders);
        if (!loudCheck.ok) {
          service.deleteSetPlan(cloneId, true);
          return null;
        }
      }
      // Stamp lineage `repairedFromPlanId` onto the clone's explanation.
      const explanation = {
        ...repairedStored.explanation,
        repairedFromPlanId: source.plan.id,
      };
      service.setPlans.save(repairedStored.plan, repairedStored.seed, explanation);
      return {
        status: "proposed",
        repairedPlanId: cloneId,
        remedy,
        triedKey,
        joinOrders: [...affectedOrders],
        predictedResidualsMs,
      };
    } catch {
      try {
        service.deleteSetPlan(cloneId, true);
      } catch {
        // already absent
      }
      return null;
    }
  };

  const remedies = input.onlyRemedies
    ? orderedRemediesFor(input.diagnosis).filter((r) => input.onlyRemedies!.includes(r))
    : orderedRemediesFor(input.diagnosis);
  const targetOrder = orders[0]!;
  const sortedEntries = [...source.plan.entries].sort((a, b) => a.order - b.order);
  const outEntry = sortedEntries[targetOrder];
  const inEntry = sortedEntries[targetOrder + 1];
  if (!outEntry || !inEntry || !outEntry.transitionToNext) {
    return { status: "exhausted", reason: `join ${targetOrder} has no editable transition` };
  }

  for (const remedy of remedies) {
    if (remedy === "next-candidate") {
      const outTrack = service.repository.findById(outEntry.trackId);
      const inTrack = service.repository.findById(inEntry.trackId);
      if (!outTrack || !inTrack) continue;
      const outTimeline = service.toTimeline(outTrack);
      const inTimeline = service.toTimeline(inTrack);
      const excluded = new Set<string>();
      const currentKey = outEntry.transitionToNext.parameters.candidateChosenKey;
      if (typeof currentKey === "string") excluded.add(currentKey);
      for (const k of input.triedKeys) {
        if (k.startsWith(`cand:${targetOrder}:`)) {
          excluded.add(k.slice(`cand:${targetOrder}:`.length));
        }
      }
      const targetBpm =
        typeof outEntry.transitionToNext.parameters.targetBpm === "number"
          ? outEntry.transitionToNext.parameters.targetBpm
          : (source.plan.targetBpm ?? 174);
      for (let alt = 0; alt < REPAIR_MAX_ALTERNATIVES_PER_JOIN; alt += 1) {
        const excludeBefore = new Set(excluded);
        const picked = selectBestJoinCandidate(
          { ...outTrack, analysis: outTimeline },
          { ...inTrack, analysis: inTimeline },
          {
            targetBpm,
            outgoingRate: outEntry.playbackRate,
            incomingRate: inEntry.playbackRate,
            outgoingSourceStartMs: outEntry.sourceStartMs,
            outgoingSeries: service.loudnessSeriesFor(outTrack.id),
            incomingSeries: service.loudnessSeriesFor(inTrack.id),
            excludeKeys: excludeBefore,
          },
        );
        const chosenKey = picked.diagnostics.chosenKey;
        if (!chosenKey || excluded.has(chosenKey)) break;
        excluded.add(chosenKey);
        const triedKey = `cand:${targetOrder}:${chosenKey}`;
        if (input.triedKeys.has(triedKey)) continue;
        const proposed = await tryOnFreshClone(remedy, triedKey, (cloneId) => {
          const rebuilt = rebuildPlanWithExcludedJoinCandidate(
            service,
            cloneId,
            targetOrder,
            excludeBefore,
          );
          if (!rebuilt) {
            throw new Error("failed to rebuild join candidate on clone");
          }
        });
        if (proposed) return proposed;
      }
    } else if (remedy === "treatment-change") {
      const currentType = outEntry.transitionToNext.type;
      const altType = currentType === "phrase_mix" ? "bass_swap" : "phrase_mix";
      const targetBpm =
        typeof outEntry.transitionToNext.parameters.targetBpm === "number"
          ? outEntry.transitionToNext.parameters.targetBpm
          : (source.plan.targetBpm ?? 174);
      const durationMs =
        altType === "bass_swap"
          ? Math.round(phraseDurationMs(16, targetBpm))
          : outEntry.transitionToNext.durationMs;
      const triedKey = `treat:${targetOrder}:${altType}:${durationMs}`;
      if (input.triedKeys.has(triedKey)) continue;
      const proposed = await tryOnFreshClone(remedy, triedKey, (cloneId) => {
        const clonedPlan = service.getSetPlan(cloneId);
        const clonedOut = clonedPlan.entries[targetOrder]!;
        service.updateSetPlan({
          setPlanId: cloneId,
          setTransition: {
            entryId: clonedOut.id,
            type: altType,
            durationMs,
          },
        });
      });
      if (proposed) return proposed;
    } else if (remedy === "replace-track") {
      const pin = isJoinPinned(source.plan, targetOrder, input.constraints);
      const replaceIndex = pin.incomingPinned ? targetOrder : targetOrder + 1;
      const usedTrackIds = new Set(sortedEntries.map((e) => e.trackId));
      const usedFamilies = new Set(
        sortedEntries.map((e) => {
          const t = service.repository.findById(e.trackId);
          return t
            ? recordingFamilyKeyFrom({
                artist: t.artist,
                artistCanonical: t.artistCanonical,
                title: t.title,
              })
            : e.trackId;
        }),
      );
      const neighborArtists = new Set<string>();
      for (const adjIdx of [replaceIndex - 1, replaceIndex + 1]) {
        const adj = sortedEntries[adjIdx];
        if (!adj) continue;
        const t = service.repository.findById(adj.trackId);
        const k = t ? artistKey(t) : null;
        if (k) neighborArtists.add(k);
      }
      const prevTrack =
        replaceIndex > 0
          ? service.repository.findById(sortedEntries[replaceIndex - 1]!.trackId)
          : null;
      const candidates = service.repository
        .listAll()
        .filter((t) => {
          if (t.fileMissing || usedTrackIds.has(t.id)) return false;
          if (t.tags.includes("unmixable") || (t.rating != null && t.rating < 2)) return false;
          const fam = recordingFamilyKeyFrom({
            artist: t.artist,
            artistCanonical: t.artistCanonical,
            title: t.title,
          });
          if (usedFamilies.has(fam)) return false;
          const aKey = artistKey(t);
          if (aKey && neighborArtists.has(aKey)) return false;
          if (
            prevTrack &&
            !isConservativeHarmonic(harmonicRelation(prevTrack.camelotKey, t.camelotKey))
          ) {
            return false;
          }
          const tl = service.toTimeline(t);
          return Boolean(tl?.gridOk);
        })
        .sort((a, b) => a.id.localeCompare(b.id));

      const affectedNeighborOrders = [replaceIndex - 1, replaceIndex].filter(
        (idx) => idx >= 0 && idx + 1 < sortedEntries.length,
      );
      let tried = 0;
      for (const candidate of candidates) {
        if (tried >= REPAIR_MAX_ALTERNATIVES_PER_JOIN) break;
        const triedKey = `replace:${replaceIndex}:${candidate.id}`;
        if (input.triedKeys.has(triedKey)) continue;
        tried += 1;
        const proposed = await tryOnFreshClone(
          remedy,
          triedKey,
          (cloneId) => {
            const clonedPlan = service.getSetPlan(cloneId);
            const targetEntry = clonedPlan.entries[replaceIndex]!;
            service.updateSetPlan({
              setPlanId: cloneId,
              replaceTrack: { entryId: targetEntry.id, trackId: candidate.id },
            });
          },
          affectedNeighborOrders.length > 0 ? affectedNeighborOrders : orders,
        );
        if (proposed) return proposed;
      }
    }
  }

  return {
    status: "exhausted",
    reason: `no ${input.diagnosis} remedy produced a valid, passing plan for join(s) ${orders.join(", ")}`,
  };
}

/**
 * W3.3 helper extracted out of mix-workflow.ts: run one bounded
 * STORED_GRID_RESIDUAL repair attempt, mutating `row` state when scheduled
 * or recording terminal pin/exhaustion issues. Returns true if a re-render
 * was scheduled.
 */
export async function attemptWorkflowResidualRepair(
  service: CatalogService,
  row: {
    planId: string | null;
    renderJobId: string | null;
    renderJobIds: string[];
    stage: "preflight" | "scan" | "analysis" | "plan" | "validate" | "render" | "check";
    progress: { completed: number; total: number } | null;
    brief: PlanningConstraints;
    repairs?: Array<{
      attempt: number;
      at: string;
      diagnosis: "STORED_GRID_RESIDUAL" | "LOUDNESS_CONTINUITY";
      joinOrders: number[];
      remedy: string;
      sourcePlanId: string;
      repairedPlanId: string | null;
      renderJobId: string | null;
      predictedResidualsMs?: Record<string, number | null>;
      measuredResidualsMs?: Record<string, number | null>;
      outcome: string;
    }>;
    issues: Array<{
      code: string;
      severity: "warning" | "error";
      stage: string;
      retryable: boolean;
      message: string;
      nextAction: string;
    }>;
  },
  residualBlocked: Array<{ order: number; storedGridResidualMs: number | null }>,
  maxFullRenders: number,
): Promise<boolean> {
  const priorRepairs = row.repairs ?? [];
  if (priorRepairs.length >= maxFullRenders) {
    row.issues.push({
      code: "REPAIR_EXHAUSTED",
      severity: "error",
      stage: "check",
      retryable: true,
      message: `Automatic residual repair budget exhausted after ${priorRepairs.length} attempt(s).`,
      nextAction:
        "Inspect render:check for the remaining residual-failing joins and edit windows or tracks manually.",
    });
    return false;
  }
  const triedKeys = new Set(priorRepairs.map((r) => r.remedy));
  const proposal = await proposeJoinRepair(service, {
    planId: row.planId!,
    diagnosis: "STORED_GRID_RESIDUAL",
    failingJoinOrders: residualBlocked.map((j) => j.order),
    triedKeys,
    constraints: {
      startTrackId: row.brief.startTrackId,
      endTrackId: row.brief.endTrackId,
      requiredTrackIds: row.brief.requiredTrackIds,
      requiredTransitions: row.brief.requiredTransitions,
    },
  });
  const measuredResidualsMs: Record<string, number | null> = {};
  for (const j of residualBlocked) {
    measuredResidualsMs[String(j.order)] = j.storedGridResidualMs;
  }
  if (proposal.status === "proposed") {
    const nextRenderId = crypto.randomUUID();
    const attempt = {
      attempt: priorRepairs.length + 1,
      at: new Date().toISOString(),
      diagnosis: "STORED_GRID_RESIDUAL" as const,
      joinOrders: proposal.joinOrders,
      remedy: proposal.triedKey,
      sourcePlanId: row.planId!,
      repairedPlanId: proposal.repairedPlanId,
      renderJobId: nextRenderId,
      predictedResidualsMs: proposal.predictedResidualsMs,
      measuredResidualsMs,
      outcome: "re-render-scheduled",
    };
    row.repairs = [...priorRepairs, attempt];
    row.planId = proposal.repairedPlanId;
    row.renderJobId = nextRenderId;
    if (!row.renderJobIds.includes(nextRenderId)) row.renderJobIds.push(nextRenderId);
    row.stage = "render";
    row.progress = null;
    row.issues.push({
      code: "RESIDUAL_REPAIR_APPLIED",
      severity: "warning",
      stage: "check",
      retryable: true,
      message: `Automatic repair attempt ${attempt.attempt}/${maxFullRenders} (${proposal.remedy}) cloned and updated join(s) ${proposal.joinOrders.join(", ")}; re-rendering.`,
      nextAction:
        "No action needed; the workflow re-verifies the repaired render before delivering.",
    });
    return true;
  }
  const code = proposal.status === "blocked-by-pin" ? "REPAIR_BLOCKED_BY_PIN" : "REPAIR_EXHAUSTED";
  const outcome = proposal.status === "blocked-by-pin" ? "blocked-by-pin" : "exhausted";
  row.repairs = [
    ...priorRepairs,
    {
      attempt: priorRepairs.length + 1,
      at: new Date().toISOString(),
      diagnosis: "STORED_GRID_RESIDUAL",
      joinOrders: residualBlocked.map((j) => j.order),
      remedy: outcome,
      sourcePlanId: row.planId!,
      repairedPlanId: null,
      renderJobId: null,
      measuredResidualsMs,
      outcome,
    },
  ];
  row.issues.push({
    code,
    severity: "error",
    stage: "check",
    retryable: true,
    message: proposal.reason,
    nextAction:
      proposal.status === "blocked-by-pin"
        ? proposal.nextAction
        : "Inspect render:check and adjust the failing join's windows or tracks manually.",
  });
  return false;
}

export type LoudnessPreviewVerdict = "pass" | "review" | "fail" | "unmeasured" | "unavailable";

/**
 * L06 + W3.3 loudness window & track-replacement repair helper extracted out of
 * `mix-workflow.ts`:
 *  1. Try distinct `selectBestJoinCandidate` window alternatives (keeping
 *     `resolvedJoin`, alignment pins, and loudness profile intact), pre-screened
 *     by `preScreenPlanJoinLoudness`, and requiring preview `verdict === "pass"`.
 *  2. Fall back to `8-bar / 16-bar / half-duration` `setTransition` candidates,
 *     pre-screened by `preScreenPlanJoinLoudness` (never previewing a candidate
 *     whose stored series already predicts failure) and requiring `verdict === "pass"`.
 *  3. If no window alternative passes preview, try a pin-respecting compatible
 *     track replacement on a fresh clone (`repairedFromPlanId` lineage),
 *     preview-verifying every affected neighbor join (`verdict === "pass"`).
 * Always rolls back rejected mutations so a failed repair never degrades the
 * saved plan or strips `resolvedJoin`.
 */
export async function attemptWorkflowLoudnessWindowRepair(input: {
  service: CatalogService;
  row: {
    planId: string | null;
    renderJobId: string | null;
    renderJobIds: string[];
    stage: "preflight" | "scan" | "analysis" | "plan" | "validate" | "render" | "check";
    progress: { completed: number; total: number } | null;
    brief: PlanningConstraints;
    loudnessRepairs?: Array<{ windowDurationMs?: number | null }>;
    issues: Array<{
      code: string;
      severity: "warning" | "error";
      stage: string;
      retryable: boolean;
      message: string;
      nextAction: string;
    }>;
  };
  failingOrder: number;
  attempt: {
    windowDurationMs: number | null;
    outcome: string;
    renderJobId: string | null;
  };
  restoreSnapshot: () => void;
  verifyPreview: (planId: string, transitionId: string) => Promise<LoudnessPreviewVerdict>;
}): Promise<{ scheduled: true; renderJobId: string } | { scheduled: false; reason: string }> {
  const { service, row, failingOrder, attempt, restoreSnapshot, verifyPreview } = input;
  const priorAttempts = row.loudnessRepairs ?? [];
  // Prior attempts exclude the currently appended attempt at the tail.
  if (priorAttempts.slice(0, -1).some((prior) => prior.windowDurationMs != null)) {
    return {
      scheduled: false,
      reason: "window remedy already tried in an earlier attempt",
    };
  }
  restoreSnapshot();
  const basePlan = service.getSetPlan(row.planId!);
  const entry = basePlan.entries[failingOrder];
  const transition = entry?.transitionToNext ?? null;
  if (!entry || !transition) {
    return { scheduled: false, reason: "failing join has no editable transition" };
  }

  let lastReason = "no window alternative verified";

  // 1. Try distinct full-geometry candidate windows (preserves resolvedJoin & loudness).
  const outTrack = service.repository.findById(entry.trackId);
  const incomingEntry = basePlan.entries[failingOrder + 1] ?? null;
  const inTrack = incomingEntry ? service.repository.findById(incomingEntry.trackId) : null;
  if (outTrack && inTrack) {
    const excluded = new Set<string>();
    const initialKey = transition.parameters.candidateChosenKey;
    if (typeof initialKey === "string") excluded.add(initialKey);
    for (let alt = 0; alt < REPAIR_MAX_ALTERNATIVES_PER_JOIN; alt += 1) {
      restoreSnapshot();
      const rebuilt = rebuildPlanWithExcludedJoinCandidate(
        service,
        row.planId!,
        failingOrder,
        new Set(excluded),
      );
      if (!rebuilt || !rebuilt.chosenKey || excluded.has(rebuilt.chosenKey)) {
        break;
      }
      excluded.add(rebuilt.chosenKey);
      const validation = await service.validateSavedSetPlan(row.planId!);
      if (!validation.valid || !validation.renderReadiness?.ready) {
        lastReason = `candidate window ${rebuilt.chosenKey} failed render readiness`;
        continue;
      }
      try {
        service.assertPlanReadyForRender(row.planId!);
      } catch (error) {
        lastReason = `candidate window ${rebuilt.chosenKey} failed plan quality: ${error instanceof Error ? error.message : String(error)}`;
        continue;
      }
      const loudScreen = preScreenPlanJoinLoudness(service, rebuilt.plan, [failingOrder]);
      if (!loudScreen.ok) {
        lastReason = `candidate window ${rebuilt.chosenKey} pre-screened out: ${loudScreen.reason}`;
        continue;
      }
      const updatedTransition = rebuilt.plan.entries[failingOrder]?.transitionToNext;
      if (!updatedTransition) continue;
      attempt.windowDurationMs = updatedTransition.durationMs;
      const verdict = await verifyPreview(row.planId!, updatedTransition.id);
      if (verdict !== "pass") {
        lastReason = `candidate window ${rebuilt.chosenKey} measured ${verdict} in preview`;
        continue;
      }
      const repairRenderId = crypto.randomUUID();
      attempt.outcome = "window-adjusted-re-render";
      attempt.renderJobId = repairRenderId;
      row.renderJobId = repairRenderId;
      if (!row.renderJobIds.includes(repairRenderId)) row.renderJobIds.push(repairRenderId);
      row.stage = "render";
      row.progress = null;
      row.issues.push({
        code: "LOUDNESS_REPAIR_WINDOW_APPLIED",
        severity: "warning",
        stage: "check",
        retryable: true,
        message: `Loudness repair: gains could not fix join ${failingOrder}, so join ${failingOrder} switched to candidate window ${rebuilt.chosenKey} (${updatedTransition.durationMs} ms) and preview-verified (${verdict}); re-rendering and re-checking.`,
        nextAction:
          "No action needed; the workflow re-verifies the repaired render before delivering.",
      });
      return { scheduled: true, renderJobId: repairRenderId };
    }
  }

  // 2. Fallback: overlap-length adjustments (8 bars, 16 bars, half-duration),
  // pre-screened by stored loudness curves and strictly requiring preview pass.
  restoreSnapshot();
  const barMs =
    basePlan.targetBpm != null && basePlan.targetBpm > 0
      ? (4 * 60_000) / basePlan.targetBpm
      : (4 * 60_000) / 174;
  const maxOverlap = Math.min(
    entry.sourceEndMs - entry.sourceStartMs - 2_000,
    incomingEntry
      ? incomingEntry.sourceEndMs - incomingEntry.sourceStartMs - 2_000
      : entry.sourceEndMs - entry.sourceStartMs - 2_000,
  );
  const candidates = [
    Math.round(8 * barMs),
    Math.round(16 * barMs),
    Math.round(transition.durationMs / 2),
  ]
    .map((ms) => Math.min(Math.max(1_000, Math.min(120_000, ms)), Math.max(1_000, maxOverlap)))
    .filter((ms, index, all) => all.indexOf(ms) === index)
    .filter((ms) => Math.abs(ms - transition.durationMs) >= 500);

  for (const alternative of candidates) {
    restoreSnapshot();
    try {
      service.updateSetPlan({
        setPlanId: row.planId!,
        setTransition: {
          entryId: entry.id,
          type: transition.type,
          durationMs: alternative,
        },
      });
    } catch (error) {
      lastReason = `window alternative ${alternative} ms was rejected by plan validation: ${error instanceof Error ? error.message : String(error)}`;
      continue;
    }
    const validation = await service.validateSavedSetPlan(row.planId!);
    if (!validation.valid || !validation.renderReadiness?.ready) {
      lastReason = `window alternative ${alternative} ms failed render readiness`;
      continue;
    }
    try {
      service.assertPlanReadyForRender(row.planId!);
    } catch (error) {
      lastReason = `window alternative ${alternative} ms failed plan quality: ${error instanceof Error ? error.message : String(error)}`;
      continue;
    }
    const updatedPlan = service.getSetPlan(row.planId!);
    const loudScreen = preScreenPlanJoinLoudness(service, updatedPlan, [failingOrder]);
    if (!loudScreen.ok) {
      lastReason = `window alternative ${alternative} ms pre-screened out: ${loudScreen.reason}`;
      continue;
    }
    attempt.windowDurationMs = alternative;
    const updatedTransitionId =
      updatedPlan.entries[failingOrder]?.transitionToNext?.id ?? transition.id;
    const verdict = await verifyPreview(row.planId!, updatedTransitionId);
    if (verdict !== "pass") {
      lastReason = `window alternative ${alternative} ms measured ${verdict} in preview`;
      continue;
    }
    const repairRenderId = crypto.randomUUID();
    attempt.outcome = "window-adjusted-re-render";
    attempt.renderJobId = repairRenderId;
    row.renderJobId = repairRenderId;
    if (!row.renderJobIds.includes(repairRenderId)) row.renderJobIds.push(repairRenderId);
    row.stage = "render";
    row.progress = null;
    row.issues.push({
      code: "LOUDNESS_REPAIR_WINDOW_APPLIED",
      severity: "warning",
      stage: "check",
      retryable: true,
      message: `Loudness repair: gains could not fix join ${failingOrder}, so the transition was re-windowed to ${alternative} ms and preview-verified (${verdict}); re-rendering and re-checking.`,
      nextAction:
        "No action needed; the workflow re-verifies the repaired render before delivering.",
    });
    return { scheduled: true, renderJobId: repairRenderId };
  }

  // 3. Final fallback: pin-respecting compatible track replacement on a fresh
  // clone, preview-verified on every affected neighbor join before re-rendering.
  restoreSnapshot();
  const trackProposal = await proposeJoinRepair(service, {
    planId: row.planId!,
    diagnosis: "LOUDNESS_CONTINUITY",
    failingJoinOrders: [failingOrder],
    triedKeys: new Set<string>(),
    constraints: {
      startTrackId: row.brief.startTrackId,
      endTrackId: row.brief.endTrackId,
      requiredTrackIds: row.brief.requiredTrackIds,
      requiredTransitions: row.brief.requiredTransitions,
    },
    onlyRemedies: ["replace-track"],
  });
  if (trackProposal.status === "proposed") {
    const clonePlan = service.getSetPlan(trackProposal.repairedPlanId);
    let allPassed = true;
    for (const order of trackProposal.joinOrders) {
      const trId = clonePlan.entries[order]?.transitionToNext?.id;
      if (!trId) continue;
      const verdict = await verifyPreview(trackProposal.repairedPlanId, trId);
      if (verdict !== "pass") {
        lastReason = `replacement track clone measured ${verdict} in preview on join ${order}`;
        allPassed = false;
        break;
      }
    }
    if (allPassed) {
      const repairRenderId = crypto.randomUUID();
      attempt.outcome = "window-adjusted-re-render";
      attempt.renderJobId = repairRenderId;
      row.planId = trackProposal.repairedPlanId;
      row.renderJobId = repairRenderId;
      if (!row.renderJobIds.includes(repairRenderId)) row.renderJobIds.push(repairRenderId);
      row.stage = "render";
      row.progress = null;
      row.issues.push({
        code: "LOUDNESS_REPAIR_WINDOW_APPLIED",
        severity: "warning",
        stage: "check",
        retryable: true,
        message: `Loudness repair: gains and windows could not fix join ${failingOrder}, so a compatible replacement track was cloned (${trackProposal.triedKey}) and preview-verified (pass); re-rendering and re-checking.`,
        nextAction:
          "No action needed; the workflow re-verifies the repaired render before delivering.",
      });
      return { scheduled: true, renderJobId: repairRenderId };
    }
    try {
      service.deleteSetPlan(trackProposal.repairedPlanId, true);
    } catch {
      // already absent
    }
  }

  restoreSnapshot();
  return { scheduled: false, reason: lastReason };
}
