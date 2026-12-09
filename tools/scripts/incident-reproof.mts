/**
 * One-shot incident re-proof (19 October plan, owner rollout step):
 * re-check the three saved incident renders under the CURRENT
 * measurement policy and print the loudness verdicts next to the
 * investigation's reference numbers. Read-only.
 */
import { createCatalogRuntime } from "../../packages/catalog/src/index.ts";
import { loadConfig } from "../../packages/domain/src/index.ts";

const RENDERS = [
  { id: "c486cdce-9f51-4324-baaf-318cdcdeccde", label: "original (Delete)" },
  { id: "a2731397-dacb-45cf-bb89-bd7df7518f4d", label: "reported failure (Feel Love Again)" },
  { id: "8ba2e6b9-e67c-4d05-9b12-75a2ff1f4172", label: "manual adjustment + Generator" },
];

const config = loadConfig();
const runtime = createCatalogRuntime(config);
try {
  for (const render of RENDERS) {
    const job = runtime.renderJobs.findById(render.id);
    if (!job) {
      console.log(`${render.label}: job row missing`);
      continue;
    }
    console.log(`\n=== ${render.label} (${render.id}) ===`);
    console.log(`job status: ${job.status}`);
    const checked = await runtime.service.checkRender(render.id, undefined, {
      audioVerification: "off",
    });
    console.log(`ok (verified): ${checked.ok}`);
    console.log(
      `policy: ${checked.measurementPolicy}, verdict source: ${checked.verification.source}`,
    );
    const steps = checked.joins
      .map((join) => `${join.order}:${join.levelStepLu ?? "null"}(${join.levelStepStatus[0]})`)
      .join(" ");
    console.log(`join steps: ${steps}`);
    const blocked = checked.levelCheck.blockedJoinOrders;
    console.log(`blocked joins: ${JSON.stringify(blocked)}`);
    const flagged = checked.joins.filter(
      (join) =>
        (join.incomingTitle.includes("Love You So") && join.outgoingTitle.includes("Feel Love")) ||
        (join.incomingTitle.includes("Heartbeat") && join.outgoingTitle.includes("Amnesia")),
    );
    for (const join of flagged) {
      console.log(
        `  ${join.outgoingTitle} -> ${join.incomingTitle}: measured ${join.levelStepLu} LU [${join.levelStepStatus}] ${join.levelStepReason ?? ""}`,
      );
      if (join.predictedEndpointStepLu != null) {
        console.log(
          `    predicted ${join.predictedEndpointStepLu} LU (frozen contract), delta ${join.predictedMinusMeasuredLu}`,
        );
      }
    }
    console.log(`failures: ${checked.failures.length}`);
  }
} finally {
  await runtime.close();
}
