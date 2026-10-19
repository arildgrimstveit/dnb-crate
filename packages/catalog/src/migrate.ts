import type { SqliteDatabase } from "./db.ts";
import { migration001Init } from "./migrations/001_init.ts";
import { migration002Planning } from "./migrations/002_planning.ts";
import { migration003Renders } from "./migrations/003_renders.ts";
import { migration004Analysis } from "./migrations/004_analysis.ts";
import { migration005AnalysisV2 } from "./migrations/005_analysis_v2.ts";
import { migration006PublishedProvenance } from "./migrations/006_published_provenance.ts";
import { migration007GridSource } from "./migrations/007_grid_source.ts";
import { migration008CrateV3 } from "./migrations/008_crate_v3.ts";
import { migration009SelectedEvidence } from "./migrations/009_selected_evidence.ts";
import { migration010Feedback } from "./migrations/010_feedback.ts";
import { migration011ApprovedRecipes } from "./migrations/011_approved_recipes.ts";
import { migration012PlanningConstraints } from "./migrations/012_planning_constraints.ts";
import { migration013HourFeedback } from "./migrations/013_hour_feedback.ts";
import { migration014HourFeedbackHistory } from "./migrations/014_hour_feedback_history.ts";
import { migration015WorkerOwner } from "./migrations/015_worker_owner.ts";

import { migration016AnalysisStages } from "./migrations/016_analysis_stages.ts";

import { migration017MixWorkflows } from "./migrations/017_mix_workflows.ts";

import { migration018WorkerOwnerHeartbeat } from "./migrations/018_worker_owner_heartbeat.ts";
import { migration019DoubleDropRetired } from "./migrations/019_double_drop_retired.ts";
import { migration020DescriptorKeysRenamed } from "./migrations/020_descriptor_keys_renamed.ts";
import { migration021AnalysisForceDsp } from "./migrations/021_analysis_force_dsp.ts";
import { migration022RenderJobClaimFencing } from "./migrations/022_render_job_claim_fencing.ts";
import { migration023JobClaimFencingAll } from "./migrations/023_job_claim_fencing_all.ts";
import { migration024EntryRateSource } from "./migrations/024_entry_rate_source.ts";
import { migration025RenderPublishGuard } from "./migrations/025_render_publish_guard.ts";
import { migration026StageContentIdentity } from "./migrations/026_stage_content_identity.ts";
import { migration027StoredJoinContracts } from "./migrations/027_stored_join_contracts.ts";
import { migration028TrackLoudness } from "./migrations/028_track_loudness.ts";
import { migration029EntryGainProvenance } from "./migrations/029_entry_gain_provenance.ts";
import { migration030LoudnessMeterProvenance } from "./migrations/030_loudness_meter_provenance.ts";
import { migration031RenderVerification } from "./migrations/031_render_verification.ts";

export type Migration = {
  id: number;
  name: string;
  up: (db: SqliteDatabase) => void;
  foreignKeysOff?: boolean;
};

const MIGRATIONS: Migration[] = [
  migration001Init,
  migration002Planning,
  migration003Renders,
  migration004Analysis,
  migration005AnalysisV2,
  migration006PublishedProvenance,
  migration007GridSource,
  migration008CrateV3,
  migration009SelectedEvidence,
  migration010Feedback,
  migration011ApprovedRecipes,
  migration012PlanningConstraints,
  migration013HourFeedback,
  migration014HourFeedbackHistory,
  migration015WorkerOwner,
  migration016AnalysisStages,
  migration017MixWorkflows,
  migration018WorkerOwnerHeartbeat,
  migration019DoubleDropRetired,
  migration020DescriptorKeysRenamed,
  migration021AnalysisForceDsp,
  migration022RenderJobClaimFencing,
  migration023JobClaimFencingAll,
  migration024EntryRateSource,
  migration025RenderPublishGuard,
  migration026StageContentIdentity,
  migration027StoredJoinContracts,
  migration028TrackLoudness,
  migration029EntryGainProvenance,
  migration030LoudnessMeterProvenance,
  migration031RenderVerification,
];

export function runMigrations(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    db
      .prepare("SELECT id FROM schema_migrations")
      .all()
      .map((row) => Number((row as { id: number }).id)),
  );

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) {
      continue;
    }
    if (migration.foreignKeysOff === true) {
      db.pragma("foreign_keys = OFF");
    }
    const run = db.transaction(() => {
      migration.up(db);
      db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)").run(
        migration.id,
        migration.name,
        new Date().toISOString(),
      );
    });
    run();
    if (migration.foreignKeysOff === true) {
      db.pragma("foreign_keys = ON");
    }
  }
}
