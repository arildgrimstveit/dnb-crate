import { readFileSync } from "node:fs";

import { formatFinalMixReportText, type CatalogRuntime } from "@dnb-crate/catalog";
import { ENERGY_ARC_PRESETS, MOOD_PRESETS, createSetPlanInputSchema } from "@dnb-crate/domain";

import { flag, option, printJson } from "../args.ts";

export async function run(
  command: string,
  args: string[],
  runtime: CatalogRuntime,
): Promise<boolean> {
  switch (command) {
    case "mix:preflight": {
      printJson({ ok: true, data: await runtime.workflows.preflight.check() });
      return true;
    }
    case "mix:create":
    case "mix:resume":
    case "mix:status":
    case "mix:cancel": {
      const id = option(args, "--id");
      if (command !== "mix:create" && !id) throw new Error(`${command} requires --id`);
      let workflow: ReturnType<typeof runtime.workflows.get>;
      if (command === "mix:create") {
        const briefPath = option(args, "--brief-json");
        const numberOption = (name: string) =>
          option(args, name) === undefined ? undefined : Number(option(args, name));
        const moodArg = option(args, "--mood");
        if (moodArg !== undefined && !(moodArg in MOOD_PRESETS)) {
          throw new Error(
            `Unknown --mood "${moodArg}". Valid presets: ${Object.keys(MOOD_PRESETS).join(", ")}`,
          );
        }
        const energyArg = option(args, "--energy");
        if (energyArg !== undefined && !(energyArg in ENERGY_ARC_PRESETS)) {
          throw new Error(
            `Unknown --energy "${energyArg}". Valid presets: ${Object.keys(ENERGY_ARC_PRESETS).join(", ")}`,
          );
        }
        const rawBrief = briefPath
          ? (JSON.parse(readFileSync(briefPath, "utf8")) as Record<string, unknown>)
          : {
              name: option(args, "--name"),
              targetDurationMinutes: numberOption("--duration-min"),
              targetDurationMs: numberOption("--duration-ms"),
              seed: numberOption("--seed"),
            };
        if (moodArg !== undefined) {
          rawBrief.preferredMoods = [moodArg];
        }
        if (energyArg !== undefined) {
          rawBrief.requestedArc = ENERGY_ARC_PRESETS[energyArg as keyof typeof ENERGY_ARC_PRESETS];
        }
        const brief = createSetPlanInputSchema.parse(rawBrief);
        workflow = runtime.workflows.start({
          brief,
          requestToken: option(args, "--request-token") ?? crypto.randomUUID(),
          ...(flag(args, "--no-auto-repair") ? { autoRepair: false } : {}),
        });
      } else if (command === "mix:resume") workflow = await runtime.workflows.resume(id!);
      else if (command === "mix:cancel") workflow = runtime.workflows.cancel(id!);
      else workflow = runtime.workflows.get(id!);
      if (flag(args, "--wait") && (command === "mix:create" || command === "mix:resume")) {
        process.stderr.write(`Mix workflow ${workflow.id} started.\n`);
        let last = "";
        const progress = setInterval(() => {
          const current = runtime.workflows.get(workflow.id);
          const message = `${current.stage}${current.progress ? ` ${current.progress.completed}/${current.progress.total}` : ""}`;
          if (message !== last) {
            process.stderr.write(`${message}\n`);
            last = message;
          }
        }, 1000);
        try {
          workflow = await runtime.workflows.wait(workflow.id);
        } finally {
          clearInterval(progress);
        }
        if (workflow.result?.report) {
          process.stderr.write(`\n${formatFinalMixReportText(workflow.result.report)}\n`);
        }
        if (workflow.status === "failed" || workflow.status === "blocked") {
          process.stderr.write(
            `Workflow ${workflow.id} ended ${workflow.status} at stage ${workflow.stage}.\nResume: pnpm cli mix:resume --id ${workflow.id} --wait\n`,
          );
        }
      }
      const unsuccessful = workflow.status === "failed" || workflow.status === "blocked";
      printJson(
        unsuccessful
          ? {
              ok: false,
              error: {
                code: `MIX_WORKFLOW_${workflow.status.toUpperCase()}`,
                message: `${workflow.issues[0]?.message ?? `Mix workflow ended ${workflow.status}.`} (stage ${workflow.stage}; run mix:status --id ${workflow.id} for the full report)`,
                retryable: workflow.status === "blocked",
                details: {
                  workflowId: workflow.id,
                  resumeCommand: `pnpm cli mix:resume --id ${workflow.id} --wait`,
                  stage: workflow.stage,
                  issues: workflow.issues,
                },
              },
            }
          : { ok: true, data: workflow },
      );
      if (unsuccessful) process.exitCode = 1;
      return true;
    }
    default:
      return false;
  }
}
