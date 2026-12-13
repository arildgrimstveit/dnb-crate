import { mkdir } from "node:fs/promises";
import path from "node:path";

/** Generated runs stay local. Only curated reference data belongs in tools/reports. */
export const REPORT_ROOT = path.resolve(import.meta.dirname, "../../../output/reports");

export async function reportDirectory(): Promise<string> {
  await mkdir(REPORT_ROOT, { recursive: true });
  return REPORT_ROOT;
}
