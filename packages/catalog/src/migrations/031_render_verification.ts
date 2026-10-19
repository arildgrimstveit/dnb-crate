import type { Migration } from "../migrate.ts";

export const migration031RenderVerification: Migration = {
  id: 31,
  name: "render_verification",
  up(db) {
    // L05 (19 October loudness investigation): render verification is
    // persisted SEPARATELY from render-worker completion, keyed by
    // render id, output checksum and measurement-policy identity. A
    // changed file or policy invalidates the cached verdict — a
    // succeeded job never implies musical verification by itself.
    db.exec(`
      CREATE TABLE IF NOT EXISTS render_verification (
        render_job_id TEXT PRIMARY KEY REFERENCES render_jobs(id) ON DELETE CASCADE,
        output_checksum TEXT NOT NULL,
        policy TEXT NOT NULL,
        verdict_json TEXT NOT NULL,
        checked_at TEXT NOT NULL
      )
    `);
  },
};
