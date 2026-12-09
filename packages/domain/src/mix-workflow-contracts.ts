import * as z from "zod/v4";
import { createSetPlanInputSchema } from "./contracts.ts";
export const startMixWorkflowInputSchema = z.object({
  brief: createSetPlanInputSchema,
  requestToken: z.string().trim().min(1).max(200),
  /** W3.3 (Decision D4): automatic repair is on by default for workflows;
   * pass `false` to disable automatic re-resolution on verification failures. */
  autoRepair: z.boolean().optional(),
});
export const mixWorkflowIdInputSchema = z.object({ id: z.string().uuid() });
export const mixIssueSchema = z.object({
  code: z.string(),
  severity: z.enum(["warning", "error"]),
  stage: z.string(),
  trackIds: z.array(z.string()).optional(),
  count: z.number().optional(),
  retryable: z.boolean(),
  message: z.string(),
  nextAction: z.string(),
});
export const preflightDataSchema = z.object({
  dependencies: z.record(z.string(), z.string().nullable()),
  ready: z.boolean(),
  issues: z.array(mixIssueSchema),
});
export const workflowRepairAttemptSchema = z.object({
  attempt: z.number().int().positive(),
  at: z.string(),
  diagnosis: z.enum(["STORED_GRID_RESIDUAL", "LOUDNESS_CONTINUITY"]),
  joinOrders: z.array(z.number().int()),
  remedy: z.string(),
  sourcePlanId: z.string(),
  repairedPlanId: z.string().nullable(),
  renderJobId: z.string().nullable(),
  predictedResidualsMs: z.record(z.string(), z.number().nullable()).optional(),
  measuredResidualsMs: z.record(z.string(), z.number().nullable()).optional(),
  outcome: z.string(),
});

export const finalMixReportSchema = z.object({
  master: z.string().nullable(),
  listen: z.string().nullable(),
  tracklist: z.array(
    z.object({
      order: z.number().int().nonnegative(),
      artist: z.string(),
      title: z.string(),
      startMs: z.number(),
      endMs: z.number(),
    }),
  ),
  checks: z.object({
    hardGatesPassed: z.boolean(),
    measurementPolicy: z.string(),
    loudness: z.object({
      pass: z.number().int().nonnegative(),
      review: z.number().int().nonnegative(),
      fail: z.number().int().nonnegative(),
      unmeasured: z.number().int().nonnegative(),
    }),
    sourceDeckProbe: z.object({
      mode: z.enum(["off", "fast", "full"]),
      pass: z.number().int().nonnegative(),
      review: z.number().int().nonnegative(),
      fail: z.number().int().nonnegative(),
      unmeasured: z.number().int().nonnegative(),
    }),
  }),
  limitations: z.array(z.string()),
  repairs: z.object({
    totalAttempts: z.number().int().nonnegative(),
    remedies: z.array(z.string()),
  }),
});

export const mixWorkflowDataSchema = z.object({
  id: z.string().uuid(),
  brief: createSetPlanInputSchema,
  autoRepair: z.boolean().optional(),
  status: z.enum(["queued", "running", "blocked", "succeeded", "failed", "cancelled"]),
  stage: z.enum(["preflight", "scan", "analysis", "plan", "validate", "render", "check"]),
  completedStages: z.array(z.string()),
  analysisJobIds: z.array(z.string().uuid()),
  planId: z.string().uuid().nullable(),
  renderJobId: z.string().uuid().nullable(),
  candidates: z.record(z.string(), z.string()).nullable(),
  settingsIdentity: z.string(),
  effectiveSettings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  dependencies: z.record(z.string(), z.string().nullable()),
  renderJobIds: z.array(z.string().uuid()),
  progress: z.object({ completed: z.number(), total: z.number() }).nullable(),
  issues: z.array(mixIssueSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  result: z
    .object({
      verified: z.boolean(),
      master: z.string().nullable(),
      listen: z.string().nullable(),
      trackCount: z.number(),
      durationMs: z.number(),
      report: finalMixReportSchema.optional(),
    })
    .nullable(),
  repairs: z.array(workflowRepairAttemptSchema).optional(),
  loudnessRepairs: z
    .array(
      z.object({
        at: z.string(),
        measurementPolicy: z.string(),
        planRevision: z.string(),
        failingJoinOrders: z.array(z.number().int()),
        proposedGains: z.array(z.object({ entryId: z.string(), gainDb: z.number() })),
        renderJobId: z.string().nullable(),
        previewRenderId: z.string().nullable().optional(),
        previewVerdict: z.enum(["pass", "review", "fail", "unmeasured"]).nullable().optional(),
        /** L06 window remedy: the alternative transition duration tried
         * for the failing join (absent when this attempt tried none). */
        windowDurationMs: z.number().int().positive().nullable().optional(),
        outcome: z.string(),
        blocking: z
          .object({
            kind: z.string(),
            entryIndex: z.number().int(),
            joinIndex: z.number().int().nullable(),
            detail: z.string(),
          })
          .nullable(),
      }),
    )
    .optional(),
});
