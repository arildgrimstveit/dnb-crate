/**
 * Loudness regression corpus (L07, 19 October loudness investigation).
 *
 * Repeatable local verification of the loudness-continuity pipeline
 * (L00 verdict budget -> L03 profile prediction -> L04 sequence solver ->
 * L05 rendered-output curve -> L06 bounded repair) against SYNTHETIC
 * ground truth with REAL ffmpeg — the same production code path ordinary
 * create/edit/render requests use: real scan, real analysis (stored
 * time-indexed series), real render, real checkRender. No fake runner.
 *
 * Defect classes from the investigation's required-regression list:
 *   render cases (real master, real ebur128 curve):
 *     - control-matched            (expect pass)
 *     - incident-drop              3.2 dB gain step on a 3.3 LU local
 *                                  source difference = -6.5 LU (expect fail)
 *     - upward-jump                +4.5 LU rise (expect fail)
 *     - review-band                -2.5 LU residual drop (expect review)
 *     - blend-hole                 equal endpoints, deep mid-overlap hole
 *                                  (expect review)
 *     - compensated-intro-blast    quiet intro gain-matched, later body
 *                                  blasts (expect fail via body check)
 *   service cases (production services, real analysis):
 *     - replacement-inheritance    an edit cannot inherit the replaced
 *                                  track's gain (L01)
 *     - neighbor-chain-repair      fixing join 2 moves the whole chain,
 *                                  both joins stay in budget (L04)
 *     - evidence-staleness         mutated source re-measures, stable
 *                                  source reuses (L02)
 *   numerical case (production domain solver):
 *     - solver-boundary            the -11.2 LUFS headroom-boundary
 *                                  counterexample (L04)
 *
 * Taxonomy per case: TRUE-POSITIVE (defect blocked verification),
 * TRUE-NEGATIVE (control verified), DEFECT-ESCAPE (defect passed),
 * FALSE-ALARM (control blocked), INFRASTRUCTURE-ERROR (machinery
 * failed - never a verdict).
 *
 * Usage: pnpm tsx tools/scripts/loudness-regression-corpus.mts [--json]
 * Requires ffmpeg on PATH. Writes a uniquely-stamped JSON report to
 * tools/reports/ (same-day reruns never overwrite). Exit code is
 * non-zero when any case misclassifies.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  LOUDNESS_MEASUREMENT_POLICY_ID,
  solveSequenceGains,
} from "../../packages/domain/src/index.ts";
import { createCatalogRuntime } from "../../packages/catalog/src/index.ts";
import { buildIsolatedConfig } from "./lib/isolated-config.mts";

const SAMPLE_RATE = 44_100;
const BPM = 174;
const BEAT_MS = 60_000 / BPM;
const BAR_MS = BEAT_MS * 4;
const TRACK_BARS = 36;
const OUTGOING_WINDOW_BARS = 32;
const INCOMING_WINDOW_BARS = 28;
const OVERLAP_BARS = 4;
const OVERLAP_MS = Math.round(OVERLAP_BARS * BAR_MS);

/** Linear amplitude for a loudness offset from the base. */
const amp = (lu: number) => 0.5 * Math.pow(10, lu / 20);

type Section = { fromBar: number; amp: number };
type TrackSpec = { title: string; sections: Section[] };

async function writeKickTrack(filePath: string, spec: TrackSpec): Promise<{ durationMs: number }> {
  const samples = Math.ceil((TRACK_BARS * BAR_MS * SAMPLE_RATE) / 1000);
  const data = Buffer.alloc(samples * 4); // stereo int16
  for (let beat = 0; beat < TRACK_BARS * 4; beat += 1) {
    const bar = beat / 4;
    let level = spec.sections[0]!.amp;
    for (const section of spec.sections) {
      if (bar >= section.fromBar) {
        level = section.amp;
      }
    }
    const start = Math.floor((beat * BEAT_MS * SAMPLE_RATE) / 1000);
    for (let i = 0; i < Math.floor((120 * SAMPLE_RATE) / 1000); i += 1) {
      const t = i / SAMPLE_RATE;
      const envelope = Math.exp(-t * 30);
      const value = Math.sin(2 * Math.PI * 60 * t) * envelope * level;
      const idx = start + i;
      for (const ch of [0, 1]) {
        const offset = idx * 4 + ch * 2;
        if (offset + 2 <= data.length) {
          data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(value * 32767))), offset);
        }
      }
    }
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, Buffer.concat([header, data]));
  return { durationMs: (samples / SAMPLE_RATE) * 1000 };
}

type RenderCaseSpec = {
  id: string;
  description: string;
  /** Expected join verdict: "fail" | "review" | "pass". Review-band
   * cases accept review or fail (both block verification) but record
   * which was observed. */
  expected: "fail" | "review" | "pass";
  outgoing: TrackSpec;
  incoming: TrackSpec;
  outgoingGainDb: number;
  incomingGainDb: number;
};

const RENDER_CASES: RenderCaseSpec[] = [
  {
    id: "control-matched",
    description: "matched levels, zero gains — verifies clean",
    expected: "pass",
    outgoing: { title: "control-out", sections: [{ fromBar: 0, amp: amp(0) }] },
    incoming: { title: "control-in", sections: [{ fromBar: 0, amp: amp(0) }] },
    outgoingGainDb: 0,
    incomingGainDb: 0,
  },
  {
    id: "incident-drop",
    description:
      "the reported incident: loud local outgoing tail (-3.3 LU source difference) with a -3.2 dB gain step = -6.5 LU drop",
    expected: "fail",
    outgoing: {
      title: "feel-love-again",
      sections: [
        { fromBar: 0, amp: amp(-9) },
        { fromBar: 18, amp: amp(0) }, // unusually loud local tail
      ],
    },
    incoming: {
      title: "love-you-so",
      sections: [{ fromBar: 0, amp: amp(-3.3) }],
    },
    outgoingGainDb: 0,
    incomingGainDb: -3.2,
  },
  {
    id: "upward-jump",
    description: "the set's opener class: +4.5 LU rise across the handover",
    expected: "fail",
    outgoing: { title: "amnesia", sections: [{ fromBar: 0, amp: amp(-4.5) }] },
    incoming: { title: "heartbeat-loud", sections: [{ fromBar: 0, amp: amp(0) }] },
    outgoingGainDb: 0,
    incomingGainDb: 0,
  },
  {
    id: "review-band",
    description:
      "a -3.5 LU drop lands in the 3-4 LU review band and blocks verification (output-curve-v2)",
    expected: "review",
    outgoing: { title: "review-out", sections: [{ fromBar: 0, amp: amp(0) }] },
    incoming: { title: "review-in", sections: [{ fromBar: 0, amp: amp(-3.5) }] },
    outgoingGainDb: 0,
    incomingGainDb: 0,
  },
  {
    id: "blend-hole",
    description:
      "equal endpoint levels with a deep mid-overlap hole (both decks quiet under the blend)",
    expected: "review",
    outgoing: {
      title: "hole-out",
      sections: [
        { fromBar: 0, amp: amp(0) },
        { fromBar: OUTGOING_WINDOW_BARS - OVERLAP_BARS, amp: amp(-10) }, // quiet under the blend
      ],
    },
    incoming: {
      title: "hole-in",
      sections: [
        { fromBar: 0, amp: amp(-10) }, // quiet under the blend
        { fromBar: OVERLAP_BARS, amp: amp(0) },
      ],
    },
    outgoingGainDb: 0,
    incomingGainDb: 0,
  },
  {
    id: "compensated-intro-blast",
    description:
      "quiet intro gain-matched to the outgoing deck (+3 dB pin), later body blasts +7 LU",
    expected: "fail",
    outgoing: { title: "blast-out", sections: [{ fromBar: 0, amp: amp(0) }] },
    incoming: {
      title: "blast-in",
      sections: [
        { fromBar: 0, amp: amp(-3) }, // intro: 3 LU quieter, compensated by the pin
        { fromBar: 13, amp: amp(4) }, // body: 7 LU above the intro
      ],
    },
    outgoingGainDb: 0,
    incomingGainDb: 3,
  },
];

type CaseOutcome = {
  id: string;
  description: string;
  expected: string;
  observed: string;
  levelStepLu?: number | null;
  overlapExcursion?: { signedLu: number; durationMs: number } | null;
  bodyStepLu?: number | null;
  extra?: Record<string, unknown>;
  classification:
    "TRUE-POSITIVE" | "TRUE-NEGATIVE" | "DEFECT-ESCAPE" | "FALSE-ALARM" | "INFRASTRUCTURE-ERROR";
  runtimeMs: number;
};

async function prepareLibrary(root: string, specs: TrackSpec[]) {
  const library = path.join(root, "library");
  const config = buildIsolatedConfig({
    databasePath: path.join(root, "catalog.sqlite"),
    libraryRoots: [library],
    outputRoot: path.join(root, "output"),
    logLevel: "error",
    supportedExtensions: [".wav"],
  });
  const runtime = createCatalogRuntime(config);
  await mkdir(library, { recursive: true });
  for (const spec of specs) {
    await writeKickTrack(path.join(library, `${spec.title}.wav`), spec);
  }
  await runtime.service.scanLibrary();
  return { runtime, library, config };
}

async function analyzeAll(runtime: ReturnType<typeof createCatalogRuntime>): Promise<void> {
  const ids = runtime.repository.listAll().map((track) => track.id);
  const started = runtime.service.startTrackAnalysis({ trackIds: ids });
  await runtime.service.waitForAnalysisJob(started.job.id, 300_000);
}

function twoTrackPlan(
  runtime: ReturnType<typeof createCatalogRuntime>,
  spec: RenderCaseSpec,
  outId: string,
  inId: string,
) {
  const plan = {
    schemaVersion: 1 as const,
    id: crypto.randomUUID(),
    name: `loudness-corpus-${spec.id}`,
    targetDurationMs: 90_000,
    targetBpm: BPM,
    requestedArc: [
      { atFraction: 0, targetEnergy: 5 },
      { atFraction: 1, targetEnergy: 5 },
    ],
    entries: [
      {
        id: crypto.randomUUID(),
        trackId: outId,
        order: 0,
        sourceStartMs: 0,
        sourceEndMs: Math.round(OUTGOING_WINDOW_BARS * BAR_MS),
        timelineStartMs: 0,
        playbackRate: 1,
        gainDb: spec.outgoingGainDb,
        transitionToNext: {
          id: crypto.randomUUID(),
          type: "crossfade" as const,
          durationMs: OVERLAP_MS,
          outgoingCuePointId: null,
          incomingCuePointId: null,
          parameters: { purpose: "loudness-corpus", incomingTrackId: inId },
        },
      },
      {
        id: crypto.randomUUID(),
        trackId: inId,
        order: 1,
        sourceStartMs: 0,
        sourceEndMs: Math.round(INCOMING_WINDOW_BARS * BAR_MS),
        timelineStartMs: Math.round((OUTGOING_WINDOW_BARS - OVERLAP_BARS) * BAR_MS),
        playbackRate: 1,
        gainDb: spec.incomingGainDb,
        transitionToNext: null,
      },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  runtime.setPlans.save(plan, 1, {
    seed: 1,
    selected: [],
    rejected: [],
    harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
  });
  return plan;
}

async function runRenderCase(spec: RenderCaseSpec): Promise<CaseOutcome> {
  const startedAt = Date.now();
  const root = path.join(os.tmpdir(), `dnb-loudness-${spec.id}-${crypto.randomUUID()}`);
  let runtime: ReturnType<typeof createCatalogRuntime> | null = null;
  try {
    const prepared = await prepareLibrary(root, [spec.outgoing, spec.incoming]);
    runtime = prepared.runtime;
    await analyzeAll(runtime);
    const tracks = runtime.repository.listAll();
    const outId = tracks.find((t) => t.title === spec.outgoing.title)!.id;
    const inId = tracks.find((t) => t.title === spec.incoming.title)!.id;
    const plan = twoTrackPlan(runtime, spec, outId, inId);
    const render = await runtime.service.startSetRender({
      setPlanId: plan.id,
      allowLowConfidence: true,
    });
    const done = await runtime.service.waitForRenderJob(render.job.id, 300_000);
    if (done.status !== "succeeded") {
      return {
        id: spec.id,
        description: spec.description,
        expected: spec.expected,
        observed: `render-${done.status}`,
        classification: "INFRASTRUCTURE-ERROR",
        runtimeMs: Date.now() - startedAt,
      };
    }
    const checked = await runtime.service.checkRender(done.id, undefined, {
      audioVerification: "off",
    });
    const join = checked.joins[0];
    if (!join) {
      return {
        id: spec.id,
        description: spec.description,
        expected: spec.expected,
        observed: "no-join-row",
        classification: "INFRASTRUCTURE-ERROR",
        runtimeMs: Date.now() - startedAt,
      };
    }
    const observed = join.levelStepStatus;
    const blocks = observed !== "pass";
    const classification: CaseOutcome["classification"] =
      spec.expected === "pass"
        ? blocks
          ? "FALSE-ALARM"
          : "TRUE-NEGATIVE"
        : blocks
          ? "TRUE-POSITIVE"
          : "DEFECT-ESCAPE";
    return {
      id: spec.id,
      description: spec.description,
      expected: spec.expected,
      observed,
      levelStepLu: join.levelStepLu,
      overlapExcursion: join.levelCheckDetail?.overlapExcursion ?? null,
      bodyStepLu: join.levelCheckDetail?.body?.stepLu ?? null,
      extra: {
        ok: checked.ok,
        plannedLevelStepLu: join.plannedLevelStepLu,
        endpointStepLu: join.levelCheckDetail?.endpointStepLu ?? null,
        reason: join.levelStepReason,
      },
      classification,
      runtimeMs: Date.now() - startedAt,
    };
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function runReplacementCase(): Promise<CaseOutcome> {
  const startedAt = Date.now();
  const root = path.join(os.tmpdir(), `dnb-loudness-replacement-${crypto.randomUUID()}`);
  let runtime: ReturnType<typeof createCatalogRuntime> | null = null;
  try {
    // Delete: loud body. Feel Love Again (the replacement): much
    // quieter — the incident's inherited-gain class. Delete derives a
    // positive gain against the set median; the replacement must derive
    // its OWN (different) gain, not keep Delete's.
    const prepared = await prepareLibrary(root, [
      { title: "delete", sections: [{ fromBar: 0, amp: amp(0) }] },
      { title: "love-you-so", sections: [{ fromBar: 0, amp: amp(-2) }] },
      { title: "feel-love-again", sections: [{ fromBar: 0, amp: amp(-8) }] },
    ]);
    runtime = prepared.runtime;
    await analyzeAll(runtime);
    const tracks = runtime.repository.listAll();
    const deleteId = tracks.find((t) => t.title === "delete")!.id;
    const loveId = tracks.find((t) => t.title === "love-you-so")!.id;
    const feelId = tracks.find((t) => t.title === "feel-love-again")!.id;
    const spec = RENDER_CASES[0]!;
    const plan = twoTrackPlan(runtime, { ...spec, incomingGainDb: 0 }, deleteId, loveId);
    const before = runtime.service.getSetPlan(plan.id).entries[0]!.gainDb;
    const updated = runtime.service.updateSetPlan({
      setPlanId: plan.id,
      replaceTrack: { entryId: plan.entries[0]!.id, trackId: feelId },
    });
    const entry = updated.plan.entries[0]!;
    const rederived =
      entry.gainSource === "derived" && entry.gainTrackId === feelId && entry.gainDb !== before;
    return {
      id: "replacement-inheritance",
      description: "replacing a track cannot inherit the replaced track's gain (L01 provenance)",
      expected: "rederived",
      observed: rederived
        ? "rederived"
        : `gain=${entry.gainDb},source=${entry.gainSource ?? "legacy"}`,
      extra: { gainBefore: before, gainAfter: entry.gainDb, source: entry.gainSource ?? null },
      classification: rederived ? "TRUE-POSITIVE" : "DEFECT-ESCAPE",
      runtimeMs: Date.now() - startedAt,
    };
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function runNeighborChainCase(): Promise<CaseOutcome> {
  const startedAt = Date.now();
  const root = path.join(os.tmpdir(), `dnb-loudness-chain-${crypto.randomUUID()}`);
  let runtime: ReturnType<typeof createCatalogRuntime> | null = null;
  try {
    // A(-0) -> B(-1) -> C(-8): fixing B->C requires pulling B down,
    // which would break A->B unless A moves too — the joint repair.
    const prepared = await prepareLibrary(root, [
      { title: "chain-a", sections: [{ fromBar: 0, amp: amp(0) }] },
      { title: "chain-b", sections: [{ fromBar: 0, amp: amp(-1) }] },
      { title: "chain-c", sections: [{ fromBar: 0, amp: amp(-8) }] },
    ]);
    runtime = prepared.runtime;
    await analyzeAll(runtime);
    const tracks = runtime.repository.listAll();
    const aId = tracks.find((t) => t.title === "chain-a")!.id;
    const bId = tracks.find((t) => t.title === "chain-b")!.id;
    const cId = tracks.find((t) => t.title === "chain-c")!.id;
    const plan = {
      schemaVersion: 1 as const,
      id: crypto.randomUUID(),
      name: "loudness-corpus-chain",
      targetDurationMs: 120_000,
      targetBpm: BPM,
      requestedArc: [
        { atFraction: 0, targetEnergy: 5 },
        { atFraction: 1, targetEnergy: 5 },
      ],
      entries: [
        {
          id: crypto.randomUUID(),
          trackId: aId,
          order: 0,
          sourceStartMs: 0,
          sourceEndMs: Math.round(OUTGOING_WINDOW_BARS * BAR_MS),
          timelineStartMs: 0,
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: {
            id: crypto.randomUUID(),
            type: "crossfade" as const,
            durationMs: OVERLAP_MS,
            outgoingCuePointId: null,
            incomingCuePointId: null,
            parameters: { incomingTrackId: bId },
          },
        },
        {
          id: crypto.randomUUID(),
          trackId: bId,
          order: 1,
          sourceStartMs: 0,
          sourceEndMs: Math.round(OUTGOING_WINDOW_BARS * BAR_MS),
          timelineStartMs: Math.round((OUTGOING_WINDOW_BARS - OVERLAP_BARS) * BAR_MS),
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: {
            id: crypto.randomUUID(),
            type: "crossfade" as const,
            durationMs: OVERLAP_MS,
            outgoingCuePointId: null,
            incomingCuePointId: null,
            parameters: { incomingTrackId: cId },
          },
        },
        {
          id: crypto.randomUUID(),
          trackId: cId,
          order: 2,
          sourceStartMs: 0,
          sourceEndMs: Math.round(INCOMING_WINDOW_BARS * BAR_MS),
          timelineStartMs: Math.round(2 * (OUTGOING_WINDOW_BARS - OVERLAP_BARS) * BAR_MS),
          playbackRate: 1,
          gainDb: 0,
          transitionToNext: null,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    runtime.setPlans.save(plan, 1, {
      seed: 1,
      selected: [],
      rejected: [],
      harmonicCoverage: { knownJoins: 0, totalJoins: 0 },
    });
    const solved = runtime.service.solvePlanSequenceGains(plan.id, { apply: false });
    const joinsOk =
      solved.status === "solved" &&
      solved.joins.length === 2 &&
      solved.joins.every((join) => join.withinBudget === true);
    return {
      id: "neighbor-chain-repair",
      description:
        "fixing the deep B->C step moves the whole chain; both joins stay within budget (L04)",
      expected: "solved-both-budget",
      observed: joinsOk
        ? "solved-both-budget"
        : `${solved.status}: ${solved.joins.map((join) => join.withinBudget).join("/")}`,
      extra: {
        gains: solved.gains.map((gain) => gain.gainDb),
        steps: solved.joins.map((join) => join.predictedStepLu),
      },
      classification: joinsOk ? "TRUE-POSITIVE" : "DEFECT-ESCAPE",
      runtimeMs: Date.now() - startedAt,
    };
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function runEvidenceStalenessCase(): Promise<CaseOutcome> {
  const startedAt = Date.now();
  const root = path.join(os.tmpdir(), `dnb-loudness-stale-${crypto.randomUUID()}`);
  let runtime: ReturnType<typeof createCatalogRuntime> | null = null;
  try {
    const spec: TrackSpec = { title: "stale", sections: [{ fromBar: 0, amp: amp(0) }] };
    const prepared = await prepareLibrary(root, [spec]);
    runtime = prepared.runtime;
    await analyzeAll(runtime);
    const track = runtime.repository.listAll()[0]!;
    const before = runtime.analyses.getLoudness(track.id)!;
    // Mutate the source bytes: the stored series now describes OLD bytes.
    await writeKickTrack(path.join(prepared.library, "stale.wav"), {
      ...spec,
      sections: [{ fromBar: 0, amp: amp(-6) }],
    });
    const afterMutation = await runtime.service.backfillLoudnessEvidence({
      trackIds: [track.id],
    });
    const remeasured = runtime.analyses.getLoudness(track.id)!;
    const stable = await runtime.service.backfillLoudnessEvidence({
      trackIds: [track.id],
    });
    const ok =
      afterMutation.measured.length === 1 &&
      remeasured.contentHash !== before.contentHash &&
      stable.reused.length === 1 &&
      stable.measured.length === 0;
    return {
      id: "evidence-staleness",
      description:
        "mutated source re-measures under the new content hash; stable source reuses (L02)",
      expected: "remeasure-then-reuse",
      observed: ok
        ? "remeasure-then-reuse"
        : `measured=${afterMutation.measured.length},reused=${stable.reused.length}`,
      extra: {
        hashChanged: remeasured.contentHash !== before.contentHash,
        medianBefore: before.medianShortTermLufs,
        medianAfter: remeasured.medianShortTermLufs,
      },
      classification: ok ? "TRUE-POSITIVE" : "DEFECT-ESCAPE",
      runtimeMs: Date.now() - startedAt,
    };
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
}

function runSolverBoundaryCase(): CaseOutcome {
  const startedAt = Date.now();
  // The investigation's pure-helper counterexample: bodies -6.0/-7.8
  // LUFS with peaks +1.9/+3.3 dBTP. A common-reference-at-a-body-value
  // solver leaves 3.2 LU; the chain solver attenuates to the headroom
  // boundary (-3.4 dB cap on the incoming).
  const solved = solveSequenceGains(
    [
      { id: "feel-love-again", bodyLufs: -6.0, truePeakDb: 1.9 },
      { id: "love-you-so", bodyLufs: -7.8, truePeakDb: 3.3 },
    ],
    [{ ungainedDifferenceLu: -1.8 }],
  );
  const gainB = solved.gains[1]?.gainDb ?? null;
  const ok =
    solved.status === "solved" &&
    gainB != null &&
    Math.abs(gainB - -3.3) < 0.05 &&
    solved.joins[0]?.withinBudget === true;
  return {
    id: "solver-boundary",
    description: "the -11.2 LUFS headroom-boundary counterexample closes (L04)",
    expected: "solved-at-cap",
    observed: ok ? "solved-at-cap" : `${solved.status} gainB=${gainB}`,
    extra: {
      gains: solved.gains.map((gain) => gain.gainDb),
      step: solved.joins[0]?.predictedStepLu,
    },
    classification: ok ? "TRUE-POSITIVE" : "DEFECT-ESCAPE",
    runtimeMs: Date.now() - startedAt,
  };
}

async function main(): Promise<void> {
  const jsonOnly = process.argv.includes("--json");
  if (!jsonOnly) {
    console.log("loudness regression corpus (L07) — real ffmpeg, production paths");
  }
  const outcomes: CaseOutcome[] = [];
  for (const spec of RENDER_CASES) {
    if (!jsonOnly) console.log(`  case ${spec.id} ...`);
    outcomes.push(await runRenderCase(spec));
  }
  if (!jsonOnly) console.log("  case replacement-inheritance ...");
  outcomes.push(await runReplacementCase());
  if (!jsonOnly) console.log("  case neighbor-chain-repair ...");
  outcomes.push(await runNeighborChainCase());
  if (!jsonOnly) console.log("  case evidence-staleness ...");
  outcomes.push(await runEvidenceStalenessCase());
  outcomes.push(runSolverBoundaryCase());

  const summary = {
    generatedAt: new Date().toISOString(),
    policy: LOUDNESS_MEASUREMENT_POLICY_ID,
    ffmpeg: "real",
    total: outcomes.length,
    truePositives: outcomes.filter((o) => o.classification === "TRUE-POSITIVE").length,
    trueNegatives: outcomes.filter((o) => o.classification === "TRUE-NEGATIVE").length,
    escapes: outcomes.filter((o) => o.classification === "DEFECT-ESCAPE").length,
    falseAlarms: outcomes.filter((o) => o.classification === "FALSE-ALARM").length,
    infrastructureErrors: outcomes.filter((o) => o.classification === "INFRASTRUCTURE-ERROR")
      .length,
    totalRuntimeMs: outcomes.reduce((sum, o) => sum + o.runtimeMs, 0),
  };
  const report = { summary, cases: outcomes };
  const reportsDir = path.join(process.cwd(), "tools", "reports");
  await mkdir(reportsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reportPath = path.join(reportsDir, `loudness-regression-corpus-${stamp}.json`);
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const outcome of outcomes) {
      console.log(
        `  ${outcome.classification.padEnd(22)} ${outcome.id}: expected=${outcome.expected} observed=${outcome.observed}` +
          (outcome.levelStepLu != null ? ` step=${outcome.levelStepLu} LU` : ""),
      );
    }
    console.log(`summary: ${JSON.stringify(summary)}`);
    console.log(`report: ${path.relative(process.cwd(), reportPath)}`);
  }
  const healthy =
    summary.escapes === 0 && summary.falseAlarms === 0 && summary.infrastructureErrors === 0;
  if (!healthy) {
    process.exitCode = 1;
  }
}

await main();
