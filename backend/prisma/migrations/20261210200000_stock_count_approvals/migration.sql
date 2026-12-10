BEGIN;
CREATE TABLE stock_count_approvals (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 count_id uuid NOT NULL REFERENCES stock_counts(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 approved_by_id uuid NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX stock_count_approvals_count_id_key ON stock_count_approvals(count_id);
CREATE INDEX stock_count_approvals_approved_by_id_idx ON stock_count_approvals(approved_by_id);
CREATE TABLE stock_count_adjustments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 approval_id uuid NOT NULL REFERENCES stock_count_approvals(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 count_line_id uuid NOT NULL REFERENCES stock_count_lines(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 movement_id uuid NOT NULL REFERENCES stock_movements(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 variance_base_quantity numeric(18,3) NOT NULL CHECK (variance_base_quantity <> 0 AND variance_base_quantity <> 'NaN'::numeric),
 reason_code text NOT NULL CHECK (reason_code IN ('BREAKAGE','CUTTING_WASTAGE','MISCOUNT','FOUND','SAMPLE','THEFT_SUSPECTED','OTHER')),
 note text CHECK (note IS NULL OR length(btrim(note)) BETWEEN 1 AND 500),
 CHECK (reason_code <> 'OTHER' OR note IS NOT NULL)
);
CREATE UNIQUE INDEX stock_count_adjustments_count_line_id_key ON stock_count_adjustments(count_line_id);
CREATE UNIQUE INDEX stock_count_adjustments_movement_id_key ON stock_count_adjustments(movement_id);
CREATE INDEX stock_count_adjustments_approval_id_idx ON stock_count_adjustments(approval_id);
-- Validate scope, submitted state and approval limit even on direct inserts.
CREATE FUNCTION stock_count_validate_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM stock_counts c JOIN stock_count_submissions s ON s.count_id=c.id JOIN team_users u ON u.company_id=c.company_id JOIN user_sites us ON us.user_id=u.id AND us.site_id=c.site_id JOIN sites site ON site.id=c.site_id AND site.company_id=c.company_id AND site.code=c.site_code WHERE c.id=NEW.count_id AND u.id=NEW.approved_by_id AND u.is_active AND site.is_active AND u.role IN ('ADMINISTRATOR','YARD_SUPERVISOR','SHOWROOM_MANAGER') AND (u.role='ADMINISTRATOR' OR NOT EXISTS (SELECT 1 FROM stock_count_lines l JOIN stock_count_submission_lines sl ON sl.count_line_id=l.id AND sl.submission_id=s.id WHERE l.count_id=c.id AND abs(sl.counted_base_quantity-l.expected_base_quantity)*200>l.expected_base_quantity))) THEN RAISE EXCEPTION 'Invalid count approval scope or threshold'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER stock_count_approval_check BEFORE INSERT ON stock_count_approvals FOR EACH ROW EXECUTE FUNCTION stock_count_validate_approval();
CREATE FUNCTION stock_count_validate_adjustment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM stock_count_approvals a JOIN stock_counts c ON c.id=a.count_id JOIN stock_count_lines l ON l.count_id=c.id JOIN stock_count_submissions s ON s.count_id=c.id JOIN stock_count_submission_lines sl ON sl.count_line_id=l.id AND sl.submission_id=s.id JOIN stock_movements m ON m.id=NEW.movement_id WHERE a.id=NEW.approval_id AND l.id=NEW.count_line_id AND NEW.variance_base_quantity=sl.counted_base_quantity-l.expected_base_quantity AND m.quantity=NEW.variance_base_quantity AND m.company_id=c.company_id AND m.item_id=l.item_code AND m.site_id=c.site_code AND m.actor_id=a.approved_by_id::text AND m.piece_delta IS NULL) THEN RAISE EXCEPTION 'Invalid count adjustment ledger linkage'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER stock_count_adjustment_check BEFORE INSERT ON stock_count_adjustments FOR EACH ROW EXECUTE FUNCTION stock_count_validate_adjustment();
-- Deferred check ensures every changed line has an adjustment before commit.
CREATE FUNCTION stock_count_validate_approval_complete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM stock_count_lines l LEFT JOIN stock_count_submissions s ON s.count_id=l.count_id LEFT JOIN stock_count_submission_lines sl ON sl.submission_id=s.id AND sl.count_line_id=l.id LEFT JOIN stock_count_adjustments ad ON ad.count_line_id=l.id AND ad.approval_id=NEW.id WHERE l.count_id=NEW.count_id AND (sl.id IS NULL OR (sl.counted_base_quantity<>l.expected_base_quantity AND ad.id IS NULL))) THEN RAISE EXCEPTION 'Count approval is incomplete'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER stock_count_approval_complete AFTER INSERT ON stock_count_approvals DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION stock_count_validate_approval_complete();
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['stock_count_approvals','stock_count_adjustments'] LOOP
  EXECUTE format('CREATE TRIGGER count_no_modify BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION stock_count_immutable()',t);
  EXECUTE format('CREATE TRIGGER count_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION stock_count_immutable()',t);
 END LOOP;
END; $$;
COMMIT;
