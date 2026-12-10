BEGIN;
CREATE TABLE stock_counts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  site_id UUID NOT NULL REFERENCES sites(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  site_code TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('RACK','ITEM_GROUP')),
  scope_label TEXT NOT NULL CHECK (length(btrim(scope_label)) BETWEEN 1 AND 200),
  created_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX stock_counts_company_id_idx ON stock_counts(company_id);
CREATE INDEX stock_counts_site_id_idx ON stock_counts(site_id);
CREATE INDEX stock_counts_created_by_id_idx ON stock_counts(created_by_id);
CREATE TABLE stock_count_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  count_id UUID NOT NULL REFERENCES stock_counts(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  item_code TEXT NOT NULL,
  product_name TEXT NOT NULL,
  base_unit TEXT NOT NULL,
  expected_base_quantity DECIMAL(18,3) NOT NULL CHECK (expected_base_quantity >= 0 AND expected_base_quantity <> 'NaN'::numeric),
  snapshot_movement_count INTEGER NOT NULL CHECK (snapshot_movement_count >= 0),
  unit_snapshot JSONB NOT NULL CHECK (jsonb_typeof(unit_snapshot) = 'array'),
  UNIQUE(count_id, product_id)
);
CREATE INDEX stock_count_lines_product_id_idx ON stock_count_lines(product_id);
CREATE TABLE stock_count_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  count_id UUID NOT NULL UNIQUE REFERENCES stock_counts(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  submitted_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX stock_count_submissions_submitted_by_id_idx ON stock_count_submissions(submitted_by_id);
CREATE TABLE stock_count_submission_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id UUID NOT NULL REFERENCES stock_count_submissions(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  count_line_id UUID NOT NULL UNIQUE REFERENCES stock_count_lines(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  unit_code TEXT NOT NULL,
  entered_quantity TEXT NOT NULL CHECK (entered_quantity ~ '^[0-9]{1,18}(\.[0-9]{1,12})?$'),
  numerator BIGINT NOT NULL CHECK (numerator > 0),
  denominator BIGINT NOT NULL CHECK (denominator > 0),
  counted_base_quantity DECIMAL(18,3) NOT NULL CHECK (counted_base_quantity >= 0 AND counted_base_quantity <> 'NaN'::numeric),
  CHECK (counted_base_quantity * denominator::numeric = entered_quantity::numeric * numerator::numeric)
);
CREATE INDEX stock_count_submission_lines_submission_id_idx ON stock_count_submission_lines(submission_id);
-- Reject cross-company or mismatched parent links, including direct inserts.
CREATE FUNCTION stock_count_validate_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sites s JOIN team_users u ON u.company_id = s.company_id WHERE s.id = NEW.site_id AND s.company_id = NEW.company_id AND s.code = NEW.site_code AND u.id = NEW.created_by_id) THEN RAISE EXCEPTION 'Invalid count company or site'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER stock_count_scope_check BEFORE INSERT ON stock_counts FOR EACH ROW EXECUTE FUNCTION stock_count_validate_scope();
CREATE FUNCTION stock_count_validate_product() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM stock_counts c JOIN products p ON p.company_id = c.company_id WHERE c.id = NEW.count_id AND p.id = NEW.product_id AND p.code = NEW.item_code AND p.base_unit = NEW.base_unit AND NOT p.tracks_pieces) THEN RAISE EXCEPTION 'Invalid count product'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER stock_count_product_check BEFORE INSERT ON stock_count_lines FOR EACH ROW EXECUTE FUNCTION stock_count_validate_product();
CREATE FUNCTION stock_count_validate_submitter() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM stock_counts c JOIN team_users u ON u.company_id = c.company_id WHERE c.id = NEW.count_id AND u.id = NEW.submitted_by_id) THEN RAISE EXCEPTION 'Invalid count submitter'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER stock_count_submitter_check BEFORE INSERT ON stock_count_submissions FOR EACH ROW EXECUTE FUNCTION stock_count_validate_submitter();
CREATE FUNCTION stock_count_validate_submission_line() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM stock_count_submissions s JOIN stock_count_lines l ON l.count_id = s.count_id WHERE s.id = NEW.submission_id AND l.id = NEW.count_line_id AND l.unit_snapshot @> jsonb_build_array(jsonb_build_object('unitCode', NEW.unit_code, 'numerator', NEW.numerator::text, 'denominator', NEW.denominator::text))) THEN RAISE EXCEPTION 'Invalid count submission line or unit snapshot'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER stock_count_submission_line_check BEFORE INSERT ON stock_count_submission_lines FOR EACH ROW EXECUTE FUNCTION stock_count_validate_submission_line();
CREATE FUNCTION stock_count_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Stock count audit records are append-only'; END; $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['stock_counts','stock_count_lines','stock_count_submissions','stock_count_submission_lines'] LOOP
    EXECUTE format('CREATE TRIGGER count_no_modify BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION stock_count_immutable()', t);
    EXECUTE format('CREATE TRIGGER count_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION stock_count_immutable()', t);
  END LOOP;
END; $$;
COMMIT;
