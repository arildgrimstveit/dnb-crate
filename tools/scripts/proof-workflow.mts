/**
 * Owner rollout proof: run ONE first-mix workflow on the real catalog
 * through the complete loudness-continuity pipeline (section-aware
 * planning with the freshly backfilled series, L04 solver at placement,
 * L05 curve verification, L06 bounded repair with preview gates) and
 * print the delivery result. Writes a summary the owner can audition.
 */
import { createCatalogRuntime } from "../../packages/catalog/src/index.ts";
import { loadConfig } from "../../packages/domain/src/index.ts";

const MINUTES = Number(process.argv[2] ?? 15);
const SEED = Number(process.argv[3] ?? 41);
const MOODS = (process.argv[4] ?? "liquid").split(",").filter(Boolean);

const config = loadConfig();
const runtime = createCatalogRuntime(config);
const token = `proof-${new Date().toISOString().replace(/[:.]/g, "-")}`;
try {
  const row = runtime.workflows.start({
    brief: {
      name: `Loudness proof ${MINUTES}min seed${SEED}`,
      targetDurationMinutes: MINUTES,
      seed: SEED,
      preferredMoods: MOODS,
    },
    requestToken: token,
  });
  console.log(`workflow ${row.id} started (token ${token})`);
  runtime.workflows.canRun = () => true;
  runtime.workflows.kick();
  const started = Date.now();
  // Poll until terminal.
  for (;;) {
    const current = runtime.workflows.get(row.id);
    if (
      current.status === "succeeded" ||
      current.status === "failed" ||
      current.status === "blocked" ||
      current.status === "cancelled"
    ) {
      const minutes = ((Date.now() - started) / 60_000).toFixed(1);
      console.log(`\nstatus: ${current.status} after ${minutes} min (stage ${current.stage})`);
      console.log(`result: ${JSON.stringify(current.result)}`);
      console.log(`repairs: ${JSON.stringify(current.loudnessRepairs ?? [], null, 2)}`);
      console.log(
        `issues: ${JSON.stringify(
          current.issues.map(
            (issue) =>
              `${(issue.severity[0] ?? "?").toUpperCase()} ${issue.code}: ${issue.message.slice(0, 160)}`,
          ),
          null,
          2,
        )}`,
      );
      if (current.renderJobId) {
        try {
          const check = await runtime.service.checkRender(current.renderJobId, undefined, {
            audioVerification: "off",
          });
          console.log(`\nfinal check ok=${check.ok} policy=${check.measurementPolicy}`);
          const steps = check.joins
            .map((join) => `${join.order}:${join.levelStepLu ?? "?"}(${join.levelStepStatus[0]})`)
            .join(" ");
          console.log(`join steps: ${steps}`);
          const worst = check.joins.reduce(
            (max, join) => Math.max(max, Math.abs(join.levelStepLu ?? 0)),
            0,
          );
          console.log(`worst |step|: ${worst.toFixed(2)} LU over ${check.joins.length} joins`);
          const predicted = check.joins.filter((join) => join.predictedEndpointStepLu != null);
          console.log(
            `predicted-vs-measured deltas: ${
              predicted.map((join) => `${join.order}:${join.predictedMinusMeasuredLu}`).join(" ") ||
              "(none frozen)"
            }`,
          );
        } catch (error) {
          console.log(
            `final check unavailable: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
} finally {
  await runtime.close();
}
