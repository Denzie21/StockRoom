BEGIN;
CREATE TABLE offcut_identities (
 id UUID PRIMARY KEY,
 root_cut_id UUID NOT NULL REFERENCES steel_cuts(id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX offcut_identities_root_cut_id_idx ON offcut_identities(root_cut_id);
INSERT INTO offcut_identities(id, root_cut_id) SELECT id, id FROM steel_cuts;
CREATE TABLE offcut_consumptions (
 source_id UUID PRIMARY KEY REFERENCES offcut_identities(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 kind TEXT NOT NULL CHECK (kind IN ('ISSUE','RECUT'))
);
INSERT INTO offcut_consumptions(source_id,kind) SELECT cut_id,'ISSUE' FROM offcut_issuances;
CREATE TABLE offcut_recuts (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 root_cut_id UUID NOT NULL REFERENCES steel_cuts(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 source_id UUID NOT NULL REFERENCES offcut_identities(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 reference TEXT NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 128),
 reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 128),
 recut_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 recut_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 issued_pieces JSONB NOT NULL,
 remainder_length_mm INTEGER NOT NULL CHECK (remainder_length_mm > 0),
 remainder_weight_kg DECIMAL(18,3) NOT NULL CHECK (remainder_weight_kg > 0 AND remainder_weight_kg < 'Infinity'::numeric),
 remainder_location TEXT NOT NULL CHECK (length(btrim(remainder_location)) BETWEEN 1 AND 128),
 minimum_usable_length_mm INTEGER NOT NULL CHECK (minimum_usable_length_mm IN (500,1000)),
 loss_length_mm INTEGER NOT NULL CHECK (loss_length_mm >= 0),
 loss_weight_kg DECIMAL(18,3) NOT NULL CHECK (loss_weight_kg >= 0 AND loss_weight_kg < 'Infinity'::numeric),
 CHECK ((loss_length_mm = 0) = (loss_weight_kg = 0)),
 CHECK (id <> source_id)
);
CREATE UNIQUE INDEX offcut_recuts_source_id_key ON offcut_recuts(source_id);
CREATE UNIQUE INDEX offcut_recuts_company_id_reference_key ON offcut_recuts(company_id,reference);
CREATE INDEX offcut_recuts_root_cut_id_idx ON offcut_recuts(root_cut_id);
CREATE INDEX offcut_recuts_recut_by_id_idx ON offcut_recuts(recut_by_id);
ALTER TABLE offcut_issuances ALTER COLUMN cut_id DROP NOT NULL;
ALTER TABLE offcut_issuances ADD COLUMN recut_id UUID REFERENCES offcut_recuts(id) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE offcut_issuances ADD CONSTRAINT offcut_issuance_source_check CHECK ((cut_id IS NOT NULL) <> (recut_id IS NOT NULL));
CREATE UNIQUE INDEX offcut_issuances_recut_id_key ON offcut_issuances(recut_id);
-- Root and descendant IDs share one namespace. No existing cut or issuance is rewritten.
CREATE FUNCTION offcut_register_root() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO offcut_identities(id,root_cut_id) VALUES (NEW.id,NEW.id); RETURN NEW; END; $$;
CREATE TRIGGER offcut_register_root_after_insert AFTER INSERT ON steel_cuts FOR EACH ROW EXECUTE FUNCTION offcut_register_root();
CREATE FUNCTION offcut_register_child() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO offcut_identities(id,root_cut_id) VALUES (NEW.id,NEW.root_cut_id); RETURN NEW; END; $$;
CREATE TRIGGER offcut_register_child_after_insert AFTER INSERT ON offcut_recuts FOR EACH ROW EXECUTE FUNCTION offcut_register_child();
-- Union the original remainder and the child of every recut. Never include intermediate
-- consumed generations as available stock. Retain their measurements for historical detail.
CREATE VIEW offcut_material AS
 SELECT c.id, c.id AS cut_id, NULL::uuid AS parent_offcut_id, c.company_id,c.product_id,c.site_id,c.site_code,c.item_code,c.reference,c.created_at,
 c.remainder_length_mm AS length_mm,c.remainder_weight_kg AS weight_kg,c.remainder_location AS location,c.remainder_status AS status,c.minimum_usable_length_mm
 FROM steel_cuts c
 UNION ALL
 SELECT r.id,r.root_cut_id,r.source_id,r.company_id,c.product_id,c.site_id,c.site_code,c.item_code,r.reference,r.recut_at,
 r.remainder_length_mm,r.remainder_weight_kg,r.remainder_location,
 CASE WHEN r.remainder_length_mm >= r.minimum_usable_length_mm THEN 'USABLE' ELSE 'SCRAP' END,r.minimum_usable_length_mm
 FROM offcut_recuts r JOIN steel_cuts c ON c.id=r.root_cut_id AND c.company_id=r.company_id;
CREATE VIEW offcut_inventory AS
 SELECT m.*, p.is_active AS product_active, s.is_active AS site_active,p.tracks_pieces,p.base_unit,
 CASE WHEN k.kind='ISSUE' THEN 'ISSUED' WHEN k.kind='RECUT' THEN 'RECUT' WHEN m.status='USABLE' THEN 'AVAILABLE' ELSE 'NOT_AVAILABLE' END AS availability,
 CASE WHEN i.id IS NOT NULL THEN jsonb_build_object('id',i.id,'reference',i.reference,'reason',i.reason,'issuedById',i.issued_by_id,'lengthMm',i.length_mm,'weightKg',i.weight_kg::text,'issuedAt',i.issued_at) END AS issuance,
 CASE WHEN r.id IS NOT NULL THEN jsonb_build_object('id',r.id,'reference',r.reference,'reason',r.reason,'recutById',r.recut_by_id,'recutAt',r.recut_at,'issuedPieces',r.issued_pieces,'cuttingLoss',jsonb_build_object('lengthMm',r.loss_length_mm,'weightKg',r.loss_weight_kg::text),'childOffcutId',r.id) END AS recut
 FROM offcut_material m JOIN products p ON p.id=m.product_id AND p.company_id=m.company_id
 JOIN sites s ON s.id=m.site_id AND s.company_id=m.company_id
 LEFT JOIN offcut_consumptions k ON k.source_id=m.id
 LEFT JOIN offcut_issuances i ON (i.cut_id=m.id OR i.recut_id=m.id) AND i.company_id=m.company_id
 LEFT JOIN offcut_recuts r ON r.source_id=m.id AND r.company_id=m.company_id;
-- The source is immutable. Lock active product/site/actor assignment while authorizing.
CREATE FUNCTION offcut_authorized_source(source UUID, tenant UUID, actor UUID) RETURNS offcut_material LANGUAGE plpgsql AS $$
DECLARE m offcut_material%ROWTYPE;
BEGIN
 SELECT * INTO m FROM offcut_material WHERE id=source AND company_id=tenant;
 IF NOT FOUND OR m.status <> 'USABLE' OR m.minimum_usable_length_mm IS NULL THEN RAISE EXCEPTION 'Invalid offcut source or classification'; END IF;
 IF NOT EXISTS (SELECT 1 FROM products p JOIN sites s ON s.id=m.site_id AND s.company_id=tenant
 JOIN team_users u ON u.id=actor AND u.company_id=tenant JOIN user_sites us ON us.user_id=u.id AND us.site_id=s.id
 WHERE p.id=m.product_id AND p.company_id=tenant AND p.is_active AND p.tracks_pieces AND p.base_unit='KG' AND s.is_active AND u.is_active AND u.role IN ('ADMINISTRATOR','YARD_SUPERVISOR') FOR SHARE OF p,s,u,us) THEN RAISE EXCEPTION 'Invalid offcut authorization or active stock scope'; END IF;
 RETURN m;
END; $$;
-- Replace only the prior insert validator, retaining its append-only triggers.
CREATE OR REPLACE FUNCTION offcut_issuance_validate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m offcut_material%ROWTYPE;
BEGIN
 IF (NEW.cut_id IS NOT NULL) = (NEW.recut_id IS NOT NULL) THEN RAISE EXCEPTION 'Exactly one offcut source is required'; END IF;
 m := offcut_authorized_source(COALESCE(NEW.cut_id,NEW.recut_id),NEW.company_id,NEW.issued_by_id);
 IF (NEW.cut_id IS NOT NULL AND m.parent_offcut_id IS NOT NULL) OR (NEW.recut_id IS NOT NULL AND m.parent_offcut_id IS NULL) OR NEW.length_mm <> m.length_mm OR NEW.weight_kg <> m.weight_kg THEN RAISE EXCEPTION 'Invalid offcut issuance measurements or source'; END IF;
 INSERT INTO offcut_consumptions(source_id,kind) VALUES(m.id,'ISSUE');
 RETURN NEW;
END; $$;
CREATE FUNCTION offcut_recut_validate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m offcut_material%ROWTYPE; p jsonb; total_length bigint := 0; total_weight numeric := 0;
BEGIN
 m := offcut_authorized_source(NEW.source_id,NEW.company_id,NEW.recut_by_id);
 IF NEW.root_cut_id <> m.cut_id OR NEW.minimum_usable_length_mm <> m.minimum_usable_length_mm THEN RAISE EXCEPTION 'Invalid offcut lineage or threshold'; END IF;
 IF jsonb_typeof(NEW.issued_pieces) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Issued pieces must be an array'; END IF;
 IF jsonb_array_length(NEW.issued_pieces) NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'Invalid issued piece count'; END IF;
 FOR p IN SELECT value FROM jsonb_array_elements(NEW.issued_pieces) LOOP
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' OR jsonb_typeof(p->'lengthMm') IS DISTINCT FROM 'number' OR jsonb_typeof(p->'weightKg') IS DISTINCT FROM 'string' OR COALESCE(p->>'lengthMm','') !~ '^[1-9][0-9]{0,9}$' OR COALESCE(p->>'weightKg','') !~ '^[0-9]{1,15}\.[0-9]{3}$' THEN RAISE EXCEPTION 'Invalid issued piece'; END IF;
  IF (p->>'lengthMm')::bigint > 2147483647 OR (p->>'weightKg')::numeric <= 0 THEN RAISE EXCEPTION 'Invalid issued measurement'; END IF;
  total_length := total_length + (p->>'lengthMm')::bigint;
  total_weight := total_weight + (p->>'weightKg')::numeric;
 END LOOP;
 IF total_length + NEW.remainder_length_mm + NEW.loss_length_mm <> m.length_mm OR total_weight + NEW.remainder_weight_kg + NEW.loss_weight_kg <> m.weight_kg THEN RAISE EXCEPTION 'Recutting measurements do not reconcile'; END IF;
 INSERT INTO offcut_consumptions(source_id,kind) VALUES(m.id,'RECUT');
 RETURN NEW;
END; $$;
CREATE TRIGGER offcut_recut_check BEFORE INSERT ON offcut_recuts FOR EACH ROW EXECUTE FUNCTION offcut_recut_validate();
CREATE FUNCTION offcut_lineage_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Offcut lineage and consumption are append-only'; END; $$;
CREATE TRIGGER offcut_recut_no_modify BEFORE UPDATE OR DELETE ON offcut_recuts FOR EACH ROW EXECUTE FUNCTION offcut_lineage_immutable();
CREATE TRIGGER offcut_recut_no_truncate BEFORE TRUNCATE ON offcut_recuts FOR EACH STATEMENT EXECUTE FUNCTION offcut_lineage_immutable();
CREATE TRIGGER offcut_identity_no_modify BEFORE UPDATE OR DELETE ON offcut_identities FOR EACH ROW EXECUTE FUNCTION offcut_lineage_immutable();
CREATE TRIGGER offcut_identity_no_truncate BEFORE TRUNCATE ON offcut_identities FOR EACH STATEMENT EXECUTE FUNCTION offcut_lineage_immutable();
CREATE TRIGGER offcut_consumption_no_modify BEFORE UPDATE OR DELETE ON offcut_consumptions FOR EACH ROW EXECUTE FUNCTION offcut_lineage_immutable();
CREATE TRIGGER offcut_consumption_no_truncate BEFORE TRUNCATE ON offcut_consumptions FOR EACH STATEMENT EXECUTE FUNCTION offcut_lineage_immutable();
-- A direct claim must have its matching immutable operation by transaction end.
CREATE FUNCTION offcut_claim_validate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.kind='ISSUE' AND NOT EXISTS (SELECT 1 FROM offcut_issuances WHERE COALESCE(cut_id,recut_id)=NEW.source_id) THEN RAISE EXCEPTION 'Issuance claim has no issuance'; END IF;
 IF NEW.kind='RECUT' AND NOT EXISTS (SELECT 1 FROM offcut_recuts WHERE source_id=NEW.source_id) THEN RAISE EXCEPTION 'Recut claim has no recut'; END IF;
 RETURN NEW;
END; $$;
CREATE CONSTRAINT TRIGGER offcut_claim_check AFTER INSERT ON offcut_consumptions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION offcut_claim_validate();
COMMIT;
