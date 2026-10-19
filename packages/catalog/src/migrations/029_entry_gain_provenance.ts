import type { Migration } from "../migrate.ts";

export const migration029EntryGainProvenance: Migration = {
  id: 29,
  name: "entry_gain_provenance",
  up(db) {
    // L01 (19 October loudness investigation): gain provenance columns.
    // gain_source: "pinned" (deliberate setGain pin, survives rebuilds
    // verbatim), "derived" (re-derives on every rebuild), NULL = legacy
    // row written before provenance existed — frozen for replay, but the
    // first edit re-derives it (never treated as an invented user pin).
    // gain_track_id binds the decision to one source track so a
    // replacement cannot inherit the replaced track's gain; gain_policy
    // records the level-match policy version.
    // Idempotent guard like 018/022/023/024.
    const columns = db
      .prepare("SELECT name FROM pragma_table_info('set_plan_entries')")
      .all()
      .map((row) => String((row as { name: string }).name));
    if (columns.includes("gain_source")) return;
    db.exec(`
      ALTER TABLE set_plan_entries ADD COLUMN gain_source TEXT;
      ALTER TABLE set_plan_entries ADD COLUMN gain_track_id TEXT;
      ALTER TABLE set_plan_entries ADD COLUMN gain_policy INTEGER;
    `);
  },
};
