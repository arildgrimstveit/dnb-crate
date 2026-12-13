import type { HarmonicRelation } from "./keys.ts";
import type { DescriptorFilters } from "./mood-presets.ts";
import type { RenderReadiness } from "./render.ts";
import type { BpmSource, Track } from "./track.ts";

export type EnergyArcPoint = {
  atFraction: number;
  targetEnergy: number;
};

export type TransitionType = "crossfade" | "phrase_mix" | "bass_swap";

import type { JoinUnresolvedOutcome, ResolvedJoinContext } from "./contracts/resolved-join.ts";

/** Q03: transition parameter values may include the stamped resolved-join
 * context or its unresolved outcome; legacy rows carry only primitives. */
export type TransitionParameterValue =
  number | string | boolean | ResolvedJoinContext | JoinUnresolvedOutcome;
export type TransitionParameterBag = Record<string, TransitionParameterValue>;

export type TransitionPlan = {
  id: string;
  type: TransitionType;
  durationMs: number;
  outgoingCuePointId: string | null;
  incomingCuePointId: string | null;
  parameters: TransitionParameterBag;
};

export type SetPlanEntry = {
  id: string;
  trackId: string;
  order: number;
  sourceStartMs: number;
  sourceEndMs: number;
  timelineStartMs: number;
  playbackRate: number;
  /** S3 (11 October review): distinguishes an intentional rate PIN
   * (setPlaybackRate — survives every rebuild verbatim) from a DERIVED
   * chain rate (recomputed when the entry's adjacency changes). Absent on
   * legacy and derived entries, which means "derived". */
  rateSource?: "pinned";
  gainDb: number;
  /** L01 (19 October loudness investigation): provenance of `gainDb`.
   * "pinned" marks a deliberate user gain (setGain) that survives
   * rebuilds verbatim; "derived" marks a gain computed by the level-match
   * policy, re-derived on every rebuild. Absent means LEGACY (written
   * before provenance existed): the value stays frozen for replay of
   * historical renders, but the first edit re-derives it — a legacy gain
   * is never treated as an invented user pin. */
  gainSource?: "pinned" | "derived";
  /** Track identity the gain was decided for (L01 binding): a derived or
   * pinned gain never survives onto a different track's entry. */
  gainTrackId?: string;
  /** Level-match policy version that produced this gain (see
   * LEVEL_MATCH_GAIN_POLICY_VERSION); stale-policy derived gains
   * re-derive. */
  gainPolicy?: number;
  transitionToNext: TransitionPlan | null;
};

export type QualityPolicy = "strict" | "off";

export type RequiredTransitionStrength = "required" | "preferred";
export type RequiredTransitionReuse = "pair" | "recipe";

export type RequiredTransitionConstraint = {
  outgoingTrackId: string;
  incomingTrackId: string;
  recipeId?: string;
  strength: RequiredTransitionStrength;
  reuse: RequiredTransitionReuse;
  allowQualityException?: boolean;
};

export type PlanningConstraints = {
  startTrackId?: string;
  endTrackId?: string;
  requiredTrackIds?: string[];
  excludedTrackIds?: string[];
  excludedArtists?: string[];
  requiredTransitions?: RequiredTransitionConstraint[];
  artistRepeatSpacing?: number;
};

export type SetPlanV1 = {
  schemaVersion: 1;
  id: string;
  name: string;
  targetDurationMs: number;
  targetBpm: number | null;
  requestedArc: EnergyArcPoint[];
  entries: SetPlanEntry[];
  createdAt: string;
  updatedAt: string;
  rateRegionsVersion?: 1 | 2;
  handoffPolicy?: "dj-continuity-v1";
  qualityPolicy?: QualityPolicy;
  planningConstraints?: PlanningConstraints;
};

export type ScoreComponents = {
  mood: number;
  subgenre: number;
  energy: number;
  bpm: number;
  harmonic: number;
  rating: number;
  preferredArtist: number;
  exploration: number;
  repeatedArtist: number;
  recentlyUsed: number;
  missingMetadata: number;
  structure: number;
  joinLevel: number;
  joinStructure: number;
  joinAligned: number;
  joinHarmonic: number;
  joinMood: number;
  genrePrior: number;
  feedback: number;
};

export type ScoreBreakdown = {
  total: number;
  components: ScoreComponents;
  reasons: string[];
};

export type EnergyDirection = "up" | "down" | "any";

export type CreateSetPlanInput = {
  name: string;
  targetDurationMs?: number;
  /** Requested length in minutes. Wins over `targetDurationMs` when both are set. */
  targetDurationMinutes?: number;
  targetBpm?: number | null;
  bpmMin?: number;
  bpmMax?: number;
  requestedArc?: EnergyArcPoint[];
  requiredTrackIds?: string[];
  excludedTrackIds?: string[];
  excludedArtists?: string[];
  preferredMoods?: string[];
  preferredSubgenres?: string[];
  preferredTags?: string[];
  preferredArtists?: string[];
  minRating?: number;
  artistRepeatSpacing?: number;
  harmonicImportance?: number;
  explorationWeight?: number;
  /** Explicit prior mixes to diversify against; search drafts are never implicitly history.
   *  history: "auto" (default) also plans against recent qualifying mixes when
   *  no explicit ids are given; "off" disables that automatic history. */
  variety?: {
    referencePlanIds: string[];
    strength?: number;
    history?: "auto" | "off";
  };
  /** Exact replay: reuse the referenced plan's frozen history context
   *  (reference plans, artist-use counts, policy version) and seed so the
   *  same catalog + brief reproduces the same selection, despite newer
   *  plans added since. Prerequisite for dependable "repair just this
   *  join" and fresh/replay UX (review feature 4). */
  replayFromPlanId?: string;
  startTrackId?: string;
  endTrackId?: string;
  seed?: number;
  descriptors?: DescriptorFilters;
  genres?: { include?: string[]; exclude?: string[] };
  dropAnchored?: boolean;
  qualityPolicy?: QualityPolicy;
  requiredTransitions?: RequiredTransitionConstraint[];
};

export type SelectionScoreBuckets = {
  moodFit: number;
  joinQuality: number;
  keyCoverage: number;
  timeFit: number;
  lookahead: number;
  feedback: number;
};

export type SelectionExplanation = {
  trackId: string;
  title: string;
  artist: string | null;
  order: number;
  score: ScoreBreakdown;
  lookahead?: number;
  requiredProgress?: number;
  buckets?: SelectionScoreBuckets;
};

export type RejectionExplanation = {
  trackId: string;
  title: string;
  reason: string;
};

export type PlanExplanation = {
  openerSearch?: Array<{
    openerTrackId: string | null;
    durationMs: number;
    partial?: boolean;
    merit?: number;
    weakestJoinPenalty?: number;
  }>;
  /** Set when a structural edit changed track adjacencies (F7): the stored
   *  rankings below describe the pre-edit selection, and the changed joins
   *  were replanned — treat the rationale as stale until the next full plan. */
  edited?: { at: string; changedJoins: string[] };
  /** W3.2: source plan id when this plan was cloned by automatic join repair. */
  repairedFromPlanId?: string;
  variety?: {
    referencePlanIds: string[];
    strength: number;
    /** How the reference ids were resolved (F8): "explicit" from the brief,
     *  "auto" from recent qualifying plans, "off" when disabled,
     *  "replay" when reusing a referenced plan's frozen context. */
    historyMode?: "auto" | "explicit" | "off" | "replay";
    /** Frozen separately because pairs flatten plan boundaries. */
    openerTrackIds?: string[];
    /** Auto mode: per-artist plan counts the artist-rotation penalty used. */
    recentArtistUses?: Record<string, number>;
    /** Version of the auto-history selection policy (eligibility and
     *  ordering); bump when the policy changes so old explanations stay
     *  interpretable. */
    policyVersion?: number;
    trackIds: string[];
    pairs: Array<{ outgoingTrackId: string; incomingTrackId: string }>;
    repeatedTracks: number;
    repeatedPairs: number;
  };
  chainRetry?: {
    durationMs: number;
    partialReasons: string[];
    missingRequiredTransitions: string[];
    trackIds: string[];
    repairSearch?: PlanExplanation["repairSearch"];
    priorRepairSearch?: PlanExplanation["repairSearch"];
  };
  seed: number;
  selected: SelectionExplanation[];
  rejected: RejectionExplanation[];
  harmonicCoverage?: { knownJoins: number; totalJoins: number };
  originalDescriptors?: DescriptorFilters | null;
  resolvedDescriptors?: DescriptorFilters | null;
  relaxationSteps?: number;
  repairSearch?: {
    rejectionCounts: Record<string, number>;
    evaluations: number;
    invalid: number;
    limit: number;
    status: string;
    missingRequired: number;
    durationDistanceMs: number | null;
    musicalScore?: number | null;
  };
};

export type ValidationIssue = {
  code: string;
  message: string;
  entryId?: string;
  trackId?: string;
};

export type EnergyDiagnostic = {
  entryId: string;
  trackId: string;
  atFraction: number;
  actualEnergy: number | null;
  targetEnergy: number;
  deviation: number | null;
};

export type JoinKeyEvidence = {
  musicalKey: string | null;
  camelotKey: string | null;
  source: string | null;
  confidence: number;
  analyzerName: string | null;
};

export type JoinRecipeStatus = "applied" | "stale" | "none" | "protected-exception" | "adapted";
export type JoinConstraintSatisfaction =
  "satisfied" | "preferred-dropped" | "unsatisfied" | "adapted" | "exception" | "none";

export type JoinQualityReport = {
  order: number;
  outgoingTrackId: string;
  incomingTrackId: string;
  outgoingTitle: string;
  incomingTitle: string;
  outgoingKey: JoinKeyEvidence;
  incomingKey: JoinKeyEvidence;
  harmonicRelation: HarmonicRelation;
  harmonicClass: "compatible" | "risky" | "unknown";
  outgoingSourceStartMs: number;
  outgoingSourceEndMs: number;
  incomingSourceStartMs: number;
  incomingSourceEndMs: number;
  barCount: number | null;
  overlapMs: number;
  continuity?: {
    evidence: string;
    energyFloor: number | null;
    valleyBars: number | null;
    coexistenceBars: number | null;
  };
  phraseShape: string | null;
  sequentialHandoff: string | null;
  intent: string | null;
  type: TransitionType;
  fallbackReason: string | null;
  nativeOutgoingBpm: number | null;
  nativeIncomingBpm: number | null;
  joinTargetBpm: number | null;
  planTargetBpm: number | null;
  outgoingRate: number;
  incomingRate: number;
  rateRegionsVersion: number | null;
  gridOkOutgoing: boolean;
  gridOkIncoming: boolean;
  gridEngineOutgoing: string | null;
  gridEngineIncoming: string | null;
  recipeStatus: JoinRecipeStatus;
  constraintSatisfaction: JoinConstraintSatisfaction;
  unexplainedQualityIssue: boolean;
  /** Energy-death signature (2026-10 listening sessions): the outgoing fade
   * rides a dying tail while the drums never co-carry. Fails strict quality;
   * null continuity (not measured) never flags. */
  energyContinuityIssue: boolean;
  /** W2.1: pre-render stored-grid residual predicted from placed windows and beat grids. */
  predictedResidualMs?: number | null;
  predictedResidualIssue?: boolean;
};

export type PlanQualityReport = {
  joins: JoinQualityReport[];
  typeCounts: Record<TransitionType, number>;
  harmonicCounts: { compatible: number; risky: number; unknown: number };
  durationMs: number;
  durationDeltaMs: number;
  targetDurationMs: number;
  artistRepeatSpacingRequested: number;
  artistGaps: Array<{
    artist: string;
    leftOrder: number;
    rightOrder: number;
    gap: number;
  }>;
  artistSpacingViolations: Array<{
    artist: string;
    leftOrder: number;
    rightOrder: number;
    gap: number;
  }>;
  /** Interior entries whose body cannot host both join regions — the renderer
   * rejects these at render time ("no native body"); surfaced at planning so
   * windows are fixed before audio is cut. Empty when every entry is safe. */
  entryBodyWarnings: Array<{
    order: number;
    title: string | null;
    bodyMs: number;
    joinRegionsMs: number;
  }>;
  partial: boolean;
  partialReasons: string[];
  unsatisfiedRequiredTransitions?: string[];
  structurallyValid: boolean;
  qualityChecksPassed: boolean;
  readyForAudition: boolean;
  userAccepted: boolean;
  qualityPolicy: QualityPolicy | null;
};

export type ValidateSetPlanResult = {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  diagnostics: {
    durationMs: number;
    durationDeltaMs: number;
    energyByEntry: EnergyDiagnostic[];
  };
  renderReadiness?: RenderReadiness;
  quality?: PlanQualityReport;
};

export type CreateSetPlanResult = {
  plan: SetPlanV1;
  explanation: PlanExplanation;
  validation: ValidateSetPlanResult;
  partial: boolean;
  quality: PlanQualityReport;
};

export type CompatibleTrack = {
  track: Pick<
    Track,
    "id" | "artist" | "title" | "bpm" | "musicalKey" | "camelotKey" | "energy" | "rating"
  >;
  score: ScoreBreakdown;
};

export type PlanningReadiness = {
  trackId: string;
  title: string;
  ready: boolean;
  missing: string[];
  cuePointTypes: string[];
  bpmSource?: BpmSource | "hint" | null;
};

export type SetPlanSummary = {
  id: string;
  name: string;
  targetDurationMs: number;
  entryCount: number;
  createdAt: string;
  updatedAt: string;
};
