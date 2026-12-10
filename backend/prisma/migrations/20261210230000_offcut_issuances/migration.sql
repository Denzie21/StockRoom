BEGIN;
CREATE TABLE offcut_issuances (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 cut_id UUID NOT NULL REFERENCES steel_cuts(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 reference TEXT NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 128),
 reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 128),
 issued_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 length_mm INTEGER NOT NULL CHECK (length_mm > 0),
 weight_kg DECIMAL(18,3) NOT NULL CHECK (weight_kg > 0 AND weight_kg < 'Infinity'::numeric),
 issued_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX offcut_issuances_cut_id_key ON offcut_issuances(cut_id);
CREATE UNIQUE INDEX offcut_issuances_company_id_reference_key ON offcut_issuances(company_id, reference);
CREATE INDEX offcut_issuances_issued_by_id_idx ON offcut_issuances(issued_by_id);
CREATE FUNCTION offcut_issuance_validate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (
  SELECT 1 FROM steel_cuts c
  JOIN products p ON p.id = c.product_id AND p.company_id = c.company_id
  JOIN sites s ON s.id = c.site_id AND s.company_id = c.company_id
  JOIN team_users u ON u.id = NEW.issued_by_id AND u.company_id = c.company_id
  JOIN user_sites us ON us.user_id = u.id AND us.site_id = s.id
  WHERE c.id = NEW.cut_id AND c.company_id = NEW.company_id
  AND c.remainder_status = 'USABLE' AND c.remainder_length_mm = NEW.length_mm
  AND c.remainder_weight_kg = NEW.weight_kg
  AND p.is_active AND p.tracks_pieces AND p.base_unit = 'KG' AND s.is_active
  AND u.is_active AND u.role IN ('ADMINISTRATOR','YARD_SUPERVISOR')
  FOR SHARE OF p, s, u, us
 ) THEN RAISE EXCEPTION 'Invalid offcut issuance scope, classification or measurements'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER offcut_issuance_check BEFORE INSERT ON offcut_issuances FOR EACH ROW EXECUTE FUNCTION offcut_issuance_validate();
CREATE FUNCTION offcut_issuance_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Offcut issuances are append-only'; END; $$;
CREATE TRIGGER offcut_issuance_no_modify BEFORE UPDATE OR DELETE ON offcut_issuances FOR EACH ROW EXECUTE FUNCTION offcut_issuance_immutable();
CREATE TRIGGER offcut_issuance_no_truncate BEFORE TRUNCATE ON offcut_issuances FOR EACH STATEMENT EXECUTE FUNCTION offcut_issuance_immutable();
COMMIT;
