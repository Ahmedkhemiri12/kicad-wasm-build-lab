CREATE TABLE IF NOT EXISTS mechanical_review_history (
  project_id uuid NOT NULL REFERENCES electronics_projects(id) ON DELETE RESTRICT,
  position integer NOT NULL CHECK (position > 0),
  review_id uuid NOT NULL,
  snapshot_id uuid NOT NULL REFERENCES project_snapshots(id) ON DELETE RESTRICT,
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('proposed', 'diffed', 'checked', 'accepted', 'rejected')),
  actor_id text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
  prior_event_sha256 text CHECK (prior_event_sha256 ~ '^[0-9a-f]{64}$'),
  event_sha256 text NOT NULL UNIQUE CHECK (event_sha256 ~ '^[0-9a-f]{64}$'),
  details jsonb NOT NULL,
  PRIMARY KEY (project_id, position),
  UNIQUE (review_id, kind)
);

CREATE INDEX IF NOT EXISTS mechanical_review_snapshot ON mechanical_review_history(project_id, snapshot_id);
CREATE UNIQUE INDEX IF NOT EXISTS mechanical_review_single_decision
  ON mechanical_review_history(review_id) WHERE kind IN ('accepted', 'rejected');

DROP TRIGGER IF EXISTS immutable_mechanical_review ON mechanical_review_history;
CREATE TRIGGER immutable_mechanical_review
  BEFORE UPDATE OR DELETE OR TRUNCATE ON mechanical_review_history
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_audit_or_snapshot_mutation();
