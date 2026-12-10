BEGIN;
CREATE TABLE client_import_batches (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 source_sha256 TEXT NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
 payload_sha256 TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
 mapping_version TEXT NOT NULL CHECK (length(btrim(mapping_version)) BETWEEN 1 AND 200),
 recorded_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 recorded_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 site_codes TEXT[] NOT NULL CHECK (cardinality(site_codes)>0),
 report JSONB NOT NULL CHECK (jsonb_typeof(report)='object'),
 manifest JSONB NOT NULL CHECK (jsonb_typeof(manifest)='array'),
 inserted_products INTEGER NOT NULL CHECK (inserted_products>0),
 inserted_movements INTEGER NOT NULL CHECK (inserted_movements>=0),
 CHECK (jsonb_array_length(manifest)=inserted_products)
);
CREATE UNIQUE INDEX client_import_batches_company_id_source_sha256_key ON client_import_batches(company_id,source_sha256);
CREATE INDEX client_import_batches_recorded_by_id_idx ON client_import_batches(recorded_by_id);
CREATE FUNCTION client_import_batch_validate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM team_users u WHERE u.id=NEW.recorded_by_id AND u.company_id=NEW.company_id AND u.is_active AND u.role='ADMINISTRATOR' FOR SHARE) THEN
  RAISE EXCEPTION 'Invalid import administrator';
 END IF;
 IF (SELECT count(*) FROM sites s JOIN user_sites us ON us.site_id=s.id AND us.user_id=NEW.recorded_by_id WHERE s.company_id=NEW.company_id AND s.is_active AND s.code=ANY(NEW.site_codes)) <> cardinality(NEW.site_codes) THEN
  RAISE EXCEPTION 'Invalid import site scope';
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER client_import_batch_check BEFORE INSERT ON client_import_batches FOR EACH ROW EXECUTE FUNCTION client_import_batch_validate();
CREATE FUNCTION client_import_batch_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Import audit is append-only'; END; $$;
CREATE TRIGGER client_import_batch_no_modify BEFORE UPDATE OR DELETE ON client_import_batches FOR EACH ROW EXECUTE FUNCTION client_import_batch_immutable();
CREATE TRIGGER client_import_batch_no_truncate BEFORE TRUNCATE ON client_import_batches FOR EACH STATEMENT EXECUTE FUNCTION client_import_batch_immutable();
COMMIT;
