CREATE TABLE IF NOT EXISTS electronics_projects (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  visibility text NOT NULL CHECK (visibility IN ('private', 'classroom')),
  kicad_version text NOT NULL DEFAULT '10.0.7' CHECK (kicad_version = '10.0.7'),
  external_project_id uuid,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE electronics_projects ADD COLUMN IF NOT EXISTS design_review_status text
  CHECK (design_review_status = 'pending_ee_review');

CREATE TABLE IF NOT EXISTS electronics_project_members (
  project_id uuid NOT NULL REFERENCES electronics_projects(id),
  user_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor', 'tutor', 'owner')),
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE IF NOT EXISTS project_snapshots (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES electronics_projects(id),
  generation integer NOT NULL CHECK (generation > 0),
  parent_id uuid,
  toolchain_id text NOT NULL,
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'array'),
  manifest_sha256 char(64) NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (project_id, generation),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, parent_id) REFERENCES project_snapshots(project_id, id),
  CHECK ((generation = 1) = (parent_id IS NULL))
);

CREATE TABLE IF NOT EXISTS collaboration_audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES electronics_projects(id),
  actor_id text NOT NULL,
  kind text NOT NULL,
  details jsonb NOT NULL CHECK (jsonb_typeof(details) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS collaboration_audit_project_idx
  ON collaboration_audit_log(project_id, id);

CREATE TABLE IF NOT EXISTS revoked_sessions (
  issuer text NOT NULL,
  jti text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (issuer, jti)
);

CREATE OR REPLACE FUNCTION prevent_audit_or_snapshot_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Immutable records cannot be modified' USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS immutable_snapshots ON project_snapshots;
CREATE TRIGGER immutable_snapshots BEFORE UPDATE OR DELETE OR TRUNCATE ON project_snapshots
FOR EACH STATEMENT EXECUTE FUNCTION prevent_audit_or_snapshot_mutation();
DROP TRIGGER IF EXISTS immutable_audit ON collaboration_audit_log;
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON collaboration_audit_log
FOR EACH STATEMENT EXECUTE FUNCTION prevent_audit_or_snapshot_mutation();
