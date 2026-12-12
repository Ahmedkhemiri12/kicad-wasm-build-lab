CREATE TABLE IF NOT EXISTS course_kits (
    tag text PRIMARY KEY CHECK (tag ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
    name text NOT NULL,
    kicad_library_version text NOT NULL CHECK (kicad_library_version = '10.0.7')
);

CREATE TABLE IF NOT EXISTS parts_catalog (
    id text PRIMARY KEY,
    name text NOT NULL,
    manufacturer text NOT NULL,
    mpn text NOT NULL,
    supplier text NOT NULL CHECK (supplier IN ('lcsc', 'digikey')),
    supplier_sku text NOT NULL,
    supplier_url text NOT NULL,
    symbol_ref text NOT NULL,
    footprint_ref text NOT NULL,
    step_model text NOT NULL CHECK (right(step_model, 5) = '.step'),
    model_kind text NOT NULL CHECK (model_kind IN ('nominal_package', 'part_specific')),
    specs jsonb NOT NULL CHECK (jsonb_typeof(specs) = 'object'),
    course_kit_tag text NOT NULL REFERENCES course_kits(tag),
    hand_solderable boolean NOT NULL,
    approval_status text NOT NULL CHECK (approval_status IN ('approved', 'pending', 'rejected')),
    UNIQUE (supplier, supplier_sku)
);

CREATE INDEX IF NOT EXISTS parts_catalog_kit_index ON parts_catalog (course_kit_tag, approval_status, hand_solderable);
CREATE INDEX IF NOT EXISTS parts_catalog_mpn_index ON parts_catalog (lower(mpn));
CREATE INDEX IF NOT EXISTS parts_catalog_sku_index ON parts_catalog (lower(supplier_sku));

ALTER TABLE electronics_projects ADD COLUMN IF NOT EXISTS allowed_kit_only boolean NOT NULL DEFAULT false;
ALTER TABLE electronics_projects ADD COLUMN IF NOT EXISTS course_kit_tag text REFERENCES course_kits(tag);


CREATE TABLE IF NOT EXISTS course_kit_parts (
    kit_tag text NOT NULL REFERENCES course_kits(tag),
    part_id text NOT NULL REFERENCES parts_catalog(id),
    PRIMARY KEY (kit_tag, part_id)
);

CREATE INDEX IF NOT EXISTS course_kit_parts_identity_index ON course_kit_parts (part_id, kit_tag);

INSERT INTO course_kit_parts (kit_tag,part_id)
SELECT course_kit_tag,id FROM parts_catalog
ON CONFLICT DO NOTHING;
