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
} from "@dnb-crate/domain";

import type { CatalogService } from "../service.ts";
import { selectBestJoinCandidate } from "./join-candidates.ts";
import { artistKey } from "./shared.ts";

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
      // Verify every repaired join now predicts a residual within gate.
      const predictedResidualsMs: Record<string, number | null> = {};
      for (const order of orders) {
        const entry = repairedStored.plan.entries[order];
        const pred = entry?.transitionToNext?.parameters.predictedResidualMs;
        const val = typeof pred === "number" ? pred : null;
        predictedResidualsMs[String(order)] = val;
        if (
          input.diagnosis === "STORED_GRID_RESIDUAL" &&
          val != null &&
          Math.abs(val) > RENDER_CHECK_RESIDUAL_FAIL_MS
        ) {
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
        joinOrders: orders,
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

  const remedies = orderedRemediesFor(input.diagnosis);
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
            excludeKeys: excluded,
          },
        );
        const chosenKey = picked.diagnostics.chosenKey;
        if (!chosenKey || excluded.has(chosenKey)) break;
        excluded.add(chosenKey);
        const triedKey = `cand:${targetOrder}:${chosenKey}`;
        if (input.triedKeys.has(triedKey)) continue;
        const durationMs = Math.round(phraseDurationMs(picked.window.barCount, targetBpm));
        const proposed = await tryOnFreshClone(remedy, triedKey, (cloneId) => {
          const clonedPlan = service.getSetPlan(cloneId);
          const clonedOut = clonedPlan.entries[targetOrder]!;
          service.updateSetPlan({
            setPlanId: cloneId,
            setTransition: {
              entryId: clonedOut.id,
              type: clonedOut.transitionToNext!.type,
              durationMs,
            },
          });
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

      let tried = 0;
      for (const candidate of candidates) {
        if (tried >= REPAIR_MAX_ALTERNATIVES_PER_JOIN) break;
        const triedKey = `replace:${replaceIndex}:${candidate.id}`;
        if (input.triedKeys.has(triedKey)) continue;
        tried += 1;
        const proposed = await tryOnFreshClone(remedy, triedKey, (cloneId) => {
          const clonedPlan = service.getSetPlan(cloneId);
          const targetEntry = clonedPlan.entries[replaceIndex]!;
          service.updateSetPlan({
            setPlanId: cloneId,
            replaceTrack: { entryId: targetEntry.id, trackId: candidate.id },
          });
        });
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
