import type { Migration } from "../migrate.ts";

export const migration030LoudnessMeterProvenance: Migration = {
  id: 30,
  name: "loudness_meter_provenance",
  up(db) {
    // L02 (19 October loudness investigation): loudness-evidence meter
    // provenance. first_frame_ms records where the meter pass started
    // (warm-up accounting); source_duration_ms records the measured
    // source duration so windowed reads can separate "window beyond the
    // source" from "series truncated"; meter_version records the meter's
    // own identity so a meter change invalidates evidence without
    // touching DSP freshness. Existing rows keep NULL (legacy).
    // Idempotent guard like 018/022/023/024/029.
    const columns = db
      .prepare("SELECT name FROM pragma_table_info('track_loudness')")
      .all()
      .map((row) => String((row as { name: string }).name));
    if (columns.includes("meter_version")) return;
    db.exec(`
      ALTER TABLE track_loudness ADD COLUMN first_frame_ms REAL;
      ALTER TABLE track_loudness ADD COLUMN source_duration_ms INTEGER;
      ALTER TABLE track_loudness ADD COLUMN meter_version TEXT;
    `);
  },
};
