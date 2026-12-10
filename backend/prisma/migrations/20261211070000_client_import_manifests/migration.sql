BEGIN;
CREATE TABLE client_import_manifests (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 source_sha256 TEXT NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
 plan_sha256 TEXT NOT NULL CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
 mapping_version TEXT NOT NULL CHECK (length(btrim(mapping_version)) BETWEEN 1 AND 200),
 recorded_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 recorded_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 site_codes TEXT[] NOT NULL CHECK (cardinality(site_codes)>0),
 preview JSONB NOT NULL CHECK (jsonb_typeof(preview)='object'),
 plan JSONB NOT NULL CHECK (jsonb_typeof(plan)='array'),
 total_batches INTEGER NOT NULL CHECK (total_batches BETWEEN 0 AND 100000),
 CHECK (jsonb_array_length(plan)=total_batches)
);
CREATE UNIQUE INDEX client_import_manifests_company_id_source_sha256_key ON client_import_manifests(company_id,source_sha256);
CREATE INDEX client_import_manifests_recorded_by_id_idx ON client_import_manifests(recorded_by_id);
-- Reuse the preceding audit migration's authorization check (same NEW fields).
CREATE TRIGGER client_import_manifest_check BEFORE INSERT ON client_import_manifests FOR EACH ROW EXECUTE FUNCTION client_import_batch_validate();
CREATE TRIGGER client_import_manifest_no_modify BEFORE UPDATE OR DELETE ON client_import_manifests FOR EACH ROW EXECUTE FUNCTION client_import_batch_immutable();
CREATE TRIGGER client_import_manifest_no_truncate BEFORE TRUNCATE ON client_import_manifests FOR EACH STATEMENT EXECUTE FUNCTION client_import_batch_immutable();
COMMIT;
