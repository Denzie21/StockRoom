BEGIN;
CREATE TABLE steel_cuts (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 site_id UUID NOT NULL REFERENCES sites(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 site_code TEXT NOT NULL,
 item_code TEXT NOT NULL,
 reference TEXT NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 128),
 created_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 movement_id UUID NOT NULL REFERENCES stock_movements(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 input_length_mm INTEGER NOT NULL CHECK (input_length_mm > 0),
 input_weight_kg DECIMAL(18,3) NOT NULL CHECK (input_weight_kg > 0 AND input_weight_kg < 'Infinity'::numeric),
 issued_pieces JSONB NOT NULL,
 remainder_length_mm INTEGER NOT NULL CHECK (remainder_length_mm > 0),
 remainder_weight_kg DECIMAL(18,3) NOT NULL CHECK (remainder_weight_kg > 0 AND remainder_weight_kg < 'Infinity'::numeric),
 remainder_location TEXT NOT NULL CHECK (length(btrim(remainder_location)) BETWEEN 1 AND 128),
 loss_length_mm INTEGER NOT NULL CHECK (loss_length_mm >= 0),
 loss_weight_kg DECIMAL(18,3) NOT NULL CHECK (loss_weight_kg >= 0 AND loss_weight_kg < 'Infinity'::numeric),
 CHECK ((loss_length_mm = 0) = (loss_weight_kg = 0))
);
CREATE UNIQUE INDEX steel_cuts_company_id_reference_key ON steel_cuts(company_id, reference);
CREATE UNIQUE INDEX steel_cuts_movement_id_key ON steel_cuts(movement_id);
CREATE INDEX steel_cuts_company_id_product_id_site_id_idx ON steel_cuts(company_id, product_id, site_id);
CREATE INDEX steel_cuts_product_id_idx ON steel_cuts(product_id);
CREATE INDEX steel_cuts_site_id_idx ON steel_cuts(site_id);
CREATE INDEX steel_cuts_created_by_id_idx ON steel_cuts(created_by_id);
CREATE FUNCTION steel_cut_validate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p jsonb; total_length bigint := 0; total_weight numeric := 0;
BEGIN
 IF jsonb_typeof(NEW.issued_pieces) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Issued pieces must be an array'; END IF;
 IF jsonb_array_length(NEW.issued_pieces) NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'Invalid issued piece count'; END IF;
 FOR p IN SELECT value FROM jsonb_array_elements(NEW.issued_pieces) LOOP
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' OR jsonb_typeof(p->'lengthMm') IS DISTINCT FROM 'number' OR jsonb_typeof(p->'weightKg') IS DISTINCT FROM 'string' OR COALESCE(p->>'lengthMm','') !~ '^[1-9][0-9]{0,9}$' OR COALESCE(p->>'weightKg','') !~ '^[0-9]{1,15}\.[0-9]{3}$' THEN RAISE EXCEPTION 'Invalid issued piece'; END IF;
  IF (p->>'lengthMm')::bigint > 2147483647 OR (p->>'weightKg')::numeric <= 0 THEN RAISE EXCEPTION 'Invalid issued measurement'; END IF;
  total_length := total_length + (p->>'lengthMm')::bigint;
  total_weight := total_weight + (p->>'weightKg')::numeric;
 END LOOP;
 IF total_length + NEW.remainder_length_mm + NEW.loss_length_mm <> NEW.input_length_mm OR total_weight + NEW.remainder_weight_kg + NEW.loss_weight_kg <> NEW.input_weight_kg THEN RAISE EXCEPTION 'Cutting measurements do not reconcile'; END IF;
 IF NOT EXISTS (SELECT 1 FROM products p JOIN sites s ON s.company_id=p.company_id JOIN team_users u ON u.company_id=p.company_id JOIN user_sites us ON us.user_id=u.id AND us.site_id=s.id JOIN stock_movements m ON m.id=NEW.movement_id WHERE p.id=NEW.product_id AND p.company_id=NEW.company_id AND p.code=NEW.item_code AND p.is_active AND p.tracks_pieces AND p.base_unit='KG' AND s.id=NEW.site_id AND s.code=NEW.site_code AND s.is_active AND u.id=NEW.created_by_id AND u.is_active AND u.role IN ('ADMINISTRATOR','YARD_SUPERVISOR') AND m.company_id=NEW.company_id AND m.item_id=NEW.item_code AND m.site_id=NEW.site_code AND m.actor_id=NEW.created_by_id::text AND m.quantity=-NEW.input_weight_kg AND m.piece_delta=-1) THEN RAISE EXCEPTION 'Invalid cutting scope or ledger linkage'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER steel_cut_check BEFORE INSERT ON steel_cuts FOR EACH ROW EXECUTE FUNCTION steel_cut_validate();
CREATE FUNCTION steel_cut_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Steel cuts are append-only'; END; $$;
CREATE TRIGGER steel_cut_no_modify BEFORE UPDATE OR DELETE ON steel_cuts FOR EACH ROW EXECUTE FUNCTION steel_cut_immutable();
CREATE TRIGGER steel_cut_no_truncate BEFORE TRUNCATE ON steel_cuts FOR EACH STATEMENT EXECUTE FUNCTION steel_cut_immutable();
COMMIT;
