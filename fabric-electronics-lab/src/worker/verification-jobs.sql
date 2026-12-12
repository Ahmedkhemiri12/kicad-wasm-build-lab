
CREATE TABLE IF NOT EXISTS verification_jobs (
  id uuid PRIMARY KEY,
  snapshot_id uuid NOT NULL REFERENCES project_snapshots(id) ON DELETE RESTRICT,
  snapshot_b_id uuid REFERENCES project_snapshots(id) ON DELETE RESTRICT,
  kind text NOT NULL,
  requested_by text NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 128),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  receipt_sha256 char(64) CHECK (receipt_sha256 ~ '^[0-9a-f]{64}$'),
  output_sha256 char(64) CHECK (output_sha256 ~ '^[0-9a-f]{64}$'),
  receipt jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  CONSTRAINT verification_job_completion CHECK (
    (status = 'running' AND receipt IS NULL AND receipt_sha256 IS NULL AND output_sha256 IS NULL AND finished_at IS NULL)
    OR (status = 'succeeded' AND receipt IS NOT NULL AND receipt_sha256 IS NOT NULL AND output_sha256 IS NOT NULL AND finished_at IS NOT NULL)
    OR (status = 'failed' AND receipt IS NOT NULL AND receipt_sha256 IS NOT NULL AND output_sha256 IS NULL AND finished_at IS NOT NULL)
  )
);

ALTER TABLE verification_jobs ADD COLUMN IF NOT EXISTS snapshot_b_id uuid REFERENCES project_snapshots(id) ON DELETE RESTRICT;
ALTER TABLE verification_jobs DROP CONSTRAINT IF EXISTS verification_jobs_kind_check;
ALTER TABLE verification_jobs ADD CONSTRAINT verification_jobs_kind_check
  CHECK (kind IN ('erc', 'drc', 'mfg_pack', 'mcad_package', 'visual_diff', 'spice'));
ALTER TABLE verification_jobs DROP CONSTRAINT IF EXISTS verification_jobs_snapshot_pair;
ALTER TABLE verification_jobs ADD CONSTRAINT verification_jobs_snapshot_pair
  CHECK ((kind = 'visual_diff') = (snapshot_b_id IS NOT NULL));

CREATE INDEX IF NOT EXISTS verification_jobs_snapshot ON verification_jobs(snapshot_id, created_at);

CREATE OR REPLACE FUNCTION prevent_verification_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status <> 'running' THEN
    RAISE EXCEPTION 'completed verification jobs are immutable';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.snapshot_id IS DISTINCT FROM OLD.snapshot_id
    OR NEW.snapshot_b_id IS DISTINCT FROM OLD.snapshot_b_id
    OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
    OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.status = 'running'
  THEN
    RAISE EXCEPTION 'verification job identity is immutable';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS verification_jobs_immutable ON verification_jobs;
CREATE TRIGGER verification_jobs_immutable BEFORE UPDATE OR DELETE ON verification_jobs
FOR EACH ROW EXECUTE FUNCTION prevent_verification_rewrite();
