import {
  MIN_PLAYABLE_DURATION_MS,
  outputToSourceMs,
  sectionAtMs,
  type PhraseBarCount,
} from "@dnb-crate/domain";

import { scoreHandoff } from "./handoff.ts";
import {
  KIT_ON,
  activeExits,
  avoidSourceZero,
  barMsFor,
  barToMs,
  breakdownEntry,
  firstDropSection,
  incomingHeadRelEnergy,
  introBuildAt,
  lateDropMinPlayableMs,
  lateTailExit,
  pickOutgoingExit,
  relEnergy,
  relativeWindowBars,
  resolveManualMixIn,
  sectionAtBar,
  type PhraseWindow,
  type WindowTrack,
} from "./windows.ts";

export type EnumeratedWindowCandidate = {
  key: string;
  window: PhraseWindow;
  incomingHeadEnergy: number;
  baseScore: number;
};

/**
 * W2.3: enumerate feasible unbaked phrase-window candidates across 32, 16,
 * and 8 bars × outgoing exits (`pickOutgoingExit`, `activeExits`,
 * `lateTailExit`), ordered by cheap continuity score so `join-candidates.ts`
 * can lazily bake and evaluate residual, groove, loudness, and overlap
 * excursion under a strict bake budget.
 */
export function enumeratePhraseWindowCandidates(
  outgoing: WindowTrack,
  incoming: WindowTrack,
  options: {
    dropAnchored?: boolean;
    targetBpm?: number | null;
    outgoingRate?: number;
    incomingRate?: number;
    maxBars?: PhraseBarCount;
    outgoingSourceStartMs?: number;
    outgoingHeadEndMs?: number;
  } = {},
): EnumeratedWindowCandidate[] {
  const dropAnchored = options.dropAnchored !== false;
  const inAnalysis = incoming.analysis;
  const outAnalysis = outgoing.analysis;
  const inSections = inAnalysis?.sections ?? [];
  const outSections = outAnalysis?.sections ?? [];
  const inBpm = inAnalysis?.bpm ?? inAnalysis?.canonicalBpm ?? incoming.bpm;
  const outBpm = outAnalysis?.bpm ?? outAnalysis?.canonicalBpm ?? outgoing.bpm;
  const inStart = inAnalysis?.audioStartMs ?? 0;
  const inDownbeats = inAnalysis?.downbeatTimesMs ?? [];
  const drop = firstDropSection(inSections);
  const incomingDropMs = drop?.startMs ?? null;
  if (!dropAnchored || drop?.startBar == null) {
    return [];
  }
  const dropBar = drop.startBar;
  const raw: Array<{
    mixInBar: number;
    barCount: PhraseBarCount;
    mixInMs: number;
    exit: ReturnType<typeof pickOutgoingExit>;
  }> = [];
  for (const barCount of [32, 16, 8] as PhraseBarCount[]) {
    if (barCount > (options.maxBars ?? 32)) continue;
    if (barCount === 8 && options.maxBars !== 8 && dropBar >= 16 && outSections.length === 0) {
      continue;
    }
    if (dropBar < barCount) continue;
    const mixInBar = dropBar - barCount;
    const at = sectionAtBar(inSections, mixInBar, inBpm, inDownbeats, inStart);
    if (!introBuildAt(at)) {
      continue;
    }
    if (barCount === 32 && mixInBar === dropBar - 32) {
      const energy = at?.sectionEnergy ?? 0;
      if (energy < 0.12) continue;
      if (drop.startMs >= 90_000 && energy < 0.28 && !breakdownEntry(incoming, mixInBar)) {
        continue;
      }
    }
    const mixInMs = barToMs(mixInBar, inSections, inBpm, inDownbeats, inStart);
    raw.push({ mixInBar, barCount, mixInMs, exit: pickOutgoingExit(outgoing, barCount, outBpm) });
    for (const exit of activeExits(outgoing, barCount)) {
      raw.push({ mixInBar, barCount, mixInMs, exit });
    }
    const tail = lateTailExit(outgoing, barCount, outBpm);
    if (tail) {
      raw.push({ mixInBar, barCount, mixInMs, exit: tail });
    }
  }
  const minFeatured =
    lateDropMinPlayableMs(outgoing.durationMs, firstDropSection(outSections)?.startMs) ??
    MIN_PLAYABLE_DURATION_MS;
  const incomingRate = options.incomingRate && options.incomingRate > 0 ? options.incomingRate : 1;
  const outRate = options.outgoingRate && options.outgoingRate > 0 ? options.outgoingRate : 1;
  const seen = new Set<string>();
  const results: EnumeratedWindowCandidate[] = [];
  for (const item of raw) {
    const overlap = item.barCount * barMsFor(options.targetBpm ?? inBpm) * outRate;
    const end = item.exit.mixOutMs + overlap;
    const start =
      options.outgoingSourceStartMs ?? outAnalysis?.manualMixInMs ?? outAnalysis?.audioStartMs ?? 0;
    if (
      end > (outAnalysis?.audioEndMs ?? outgoing.durationMs) + 1 ||
      end - start < Math.min(minFeatured, outgoing.durationMs) ||
      item.exit.mixOutMs <= (options.outgoingHeadEndMs ?? start)
    ) {
      continue;
    }
    const headRel = incomingHeadRelEnergy(incoming, item.mixInMs, inBpm);
    let phraseShape = item.exit.phraseShape;
    if (headRel >= KIT_ON && phraseShape !== "landing") {
      phraseShape = "sequential";
    }
    const dropAnchoredMixIn = Math.max(
      inStart,
      incomingDropMs! -
        outputToSourceMs(item.barCount * barMsFor(options.targetBpm ?? inBpm), incomingRate),
    );
    const manualIn = incoming.analysis?.manualMixInMs;
    const mixInMs = avoidSourceZero(
      resolveManualMixIn(
        incoming,
        manualIn != null && Number.isFinite(manualIn) ? Math.round(manualIn) : null,
        dropAnchoredMixIn,
        inBpm,
      ),
      inDownbeats,
      inStart,
    );
    const key = `${item.barCount}:${Math.round(item.exit.mixOutMs)}:${Math.round(mixInMs)}:${item.exit.exitKind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const scored = scoreHandoff({
      barCount: item.barCount,
      phraseShape,
      exitKind: item.exit.exitKind,
      incomingHeadEnergy: headRel,
      outgoingTailEnergy: relEnergy(sectionAtMs(outSections, item.exit.mixOutMs), outSections),
      incomingBars: relativeWindowBars(incoming, item.mixInBar, item.barCount),
      outgoingBars:
        item.exit.mixOutBar == null
          ? null
          : relativeWindowBars(outgoing, item.exit.mixOutBar, item.barCount),
      incomingDropAligned: true,
    });
    results.push({
      key,
      incomingHeadEnergy: headRel,
      baseScore: scored.score,
      window: {
        mixInMs,
        mixOutMs: item.exit.mixOutMs,
        mixInBar: item.mixInBar,
        mixOutBar: item.exit.mixOutBar,
        barCount: item.barCount,
        exitKind: item.exit.exitKind,
        phraseShape,
        incomingDropMs,
        dropAnchored: true,
        alignmentOffsetMs: 0,
        alignmentPeriodMs: null,
        alignmentMode: null,
        onsetLockBeats: null,
        continuity: {
          energyFloor: scored.energyFloor,
          valleyBars: scored.valleyBars ?? 0,
          coexistenceBars: scored.coexistenceBars ?? 0,
          evidence:
            inAnalysis?.bars?.rms?.length && outAnalysis?.bars?.rms?.length
              ? "relative-bar-energy-proxy"
              : "section-energy-proxy",
          ...(scored.landingFadeBars ? { landingFadeBars: scored.landingFadeBars } : {}),
          ...(scored.landingIncomingFadeBars
            ? { landingIncomingFadeBars: scored.landingIncomingFadeBars }
            : {}),
        },
      },
    });
  }
  results.sort(
    (a, b) =>
      b.baseScore - a.baseScore ||
      b.window.mixOutMs - a.window.mixOutMs ||
      a.key.localeCompare(b.key),
  );
  return results;
}
