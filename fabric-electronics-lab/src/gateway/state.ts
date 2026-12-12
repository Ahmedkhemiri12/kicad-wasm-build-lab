import type { Pool } from 'pg';

export async function migrateClassroom(pool: Pool): Promise<void> {
  await pool.query(
    "CREATE TABLE IF NOT EXISTS classroom_drives (" +
      " project_id uuid PRIMARY KEY REFERENCES electronics_projects(id) ON DELETE CASCADE," +
      " student_id text NOT NULL," +
      " pending_tutor_id text," +
      " active_tutor_id text," +
      " epoch bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0)," +
      " CHECK (pending_tutor_id IS NULL OR pending_tutor_id <> student_id)," +
      " CHECK (active_tutor_id IS NULL OR active_tutor_id <> student_id)," +
      " CHECK (pending_tutor_id IS NULL OR active_tutor_id IS NULL)" +
    ");" +
    "CREATE TABLE IF NOT EXISTS classroom_documents (" +
      " project_id uuid NOT NULL REFERENCES electronics_projects(id) ON DELETE CASCADE," +
      " path text NOT NULL CHECK (length(path) BETWEEN 1 AND 512)," +
      " base_snapshot_id uuid NOT NULL," +
      " state bytea NOT NULL CHECK (octet_length(state) BETWEEN 1 AND 16777216)," +
      " PRIMARY KEY (project_id, path)," +
      " FOREIGN KEY (project_id, base_snapshot_id) REFERENCES project_snapshots(project_id, id)" +
    ");",
  );
}
