CREATE TABLE IF NOT EXISTS review_annotations (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES electronics_projects(id),
  snapshot_id uuid NOT NULL,
  parent_id uuid,
  target_kind text NOT NULL CHECK (target_kind IN ('schematic_sheet','pcb_layer','component_uuid','net_name')),
  target_ref text NOT NULL CHECK (length(target_ref) BETWEEN 1 AND 512),
  x double precision,
  y double precision,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_by text,
  resolved_at timestamptz,
  UNIQUE (project_id, snapshot_id, id),
  FOREIGN KEY (project_id, snapshot_id) REFERENCES project_snapshots(project_id, id),
  FOREIGN KEY (project_id, snapshot_id, parent_id) REFERENCES review_annotations(project_id, snapshot_id, id),
  CHECK ((x IS NULL AND y IS NULL) OR (x IS NOT NULL AND y IS NOT NULL AND x BETWEEN -10000000 AND 10000000 AND y BETWEEN -10000000 AND 10000000)),
  CHECK ((status = 'open' AND resolved_at IS NULL AND resolved_by IS NULL)
    OR (status = 'resolved' AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS review_annotations_project_target
  ON review_annotations(project_id, snapshot_id, target_kind, target_ref, created_at);
