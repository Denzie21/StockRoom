BEGIN;
CREATE TABLE stock_regrade_requests (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 site_id UUID NOT NULL REFERENCES sites(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 item_code TEXT NOT NULL, site_code TEXT NOT NULL,
 requested_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 reference TEXT NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 128),
 reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
 to_grade TEXT NOT NULL CHECK (to_grade IN ('SECONDS','SCRAP')),
 unit_code TEXT NOT NULL, entered_quantity TEXT NOT NULL CHECK (entered_quantity ~ '^[0-9]{1,18}(\.[0-9]{1,12})?$'),
 base_unit TEXT NOT NULL,
 base_quantity DECIMAL(18,3) NOT NULL CHECK (base_quantity > 0 AND base_quantity < 'Infinity'::numeric),
 ratio_numerator BIGINT NOT NULL CHECK (ratio_numerator > 0),
 ratio_denominator BIGINT NOT NULL CHECK (ratio_denominator > 0),
 approval_reasons TEXT[] NOT NULL,
 requested_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CHECK (entered_quantity::numeric * ratio_numerator = base_quantity * ratio_denominator)
);
CREATE UNIQUE INDEX stock_regrade_requests_company_id_reference_key ON stock_regrade_requests(company_id,reference);
CREATE INDEX stock_regrade_requests_company_id_product_id_site_id_idx ON stock_regrade_requests(company_id,product_id,site_id);
CREATE INDEX stock_regrade_requests_requested_by_id_idx ON stock_regrade_requests(requested_by_id);
CREATE TABLE stock_regrade_approvals (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 request_id UUID NOT NULL REFERENCES stock_regrade_requests(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 regrade_id UUID NOT NULL REFERENCES stock_regrades(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 approved_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 approved_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX stock_regrade_approvals_request_id_key ON stock_regrade_approvals(request_id);
CREATE UNIQUE INDEX stock_regrade_approvals_regrade_id_key ON stock_regrade_approvals(regrade_id);
CREATE INDEX stock_regrade_approvals_company_id_idx ON stock_regrade_approvals(company_id);
CREATE INDEX stock_regrade_approvals_approved_by_id_idx ON stock_regrade_approvals(approved_by_id);
CREATE FUNCTION stock_regrade_request_validate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM products p JOIN sites s ON s.company_id=p.company_id JOIN team_users u ON u.company_id=p.company_id JOIN user_sites us ON us.user_id=u.id AND us.site_id=s.id WHERE p.id=NEW.product_id AND p.company_id=NEW.company_id AND p.code=NEW.item_code AND p.is_active AND NOT p.tracks_pieces AND p.base_unit=NEW.base_unit AND s.id=NEW.site_id AND s.code=NEW.site_code AND s.is_active AND u.id=NEW.requested_by_id AND u.is_active AND u.role IN ('ADMINISTRATOR','YARD_SUPERVISOR','SHOWROOM_MANAGER') AND ((NEW.unit_code=p.base_unit AND NEW.ratio_numerator=1 AND NEW.ratio_denominator=1) OR (NEW.unit_code<>p.base_unit AND EXISTS (SELECT 1 FROM product_units pu WHERE pu.product_id=p.id AND pu.unit_code=NEW.unit_code AND pu.numerator=NEW.ratio_numerator AND pu.denominator=NEW.ratio_denominator)))) THEN RAISE EXCEPTION 'Invalid regrade request scope or conversion'; END IF;
 NEW.approval_reasons := ARRAY['COST_UNVERIFIED']::text[];
 IF (NEW.base_unit='KG' AND NEW.base_quantity>100) OR (NEW.base_unit<>'KG' AND EXISTS (SELECT 1 FROM product_units pu WHERE pu.product_id=NEW.product_id AND pu.unit_code='KG' AND NEW.base_quantity*pu.denominator>100::numeric*pu.numerator)) THEN
  NEW.approval_reasons := array_append(NEW.approval_reasons,'WEIGHT_LIMIT');
 END IF;
 IF (NEW.base_unit='BOX' AND NEW.base_quantity>20) OR (NEW.base_unit<>'BOX' AND EXISTS (SELECT 1 FROM product_units pu WHERE pu.product_id=NEW.product_id AND pu.unit_code='BOX' AND NEW.base_quantity*pu.denominator>20::numeric*pu.numerator)) THEN
  NEW.approval_reasons := array_append(NEW.approval_reasons,'BOX_LIMIT');
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER stock_regrade_request_check BEFORE INSERT ON stock_regrade_requests FOR EACH ROW EXECUTE FUNCTION stock_regrade_request_validate();
CREATE FUNCTION stock_regrade_approval_validate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM stock_regrade_requests q JOIN stock_regrades r ON r.id=NEW.regrade_id JOIN team_users u ON u.id=NEW.approved_by_id JOIN user_sites us ON us.user_id=u.id AND us.site_id=q.site_id JOIN products p ON p.id=q.product_id JOIN sites s ON s.id=q.site_id WHERE q.id=NEW.request_id AND q.company_id=NEW.company_id AND r.company_id=q.company_id AND u.company_id=q.company_id AND u.is_active AND u.role='ADMINISTRATOR' AND p.company_id=q.company_id AND p.is_active AND NOT p.tracks_pieces AND s.company_id=q.company_id AND s.is_active AND r.created_by_id=NEW.approved_by_id AND r.product_id=q.product_id AND r.site_id=q.site_id AND r.item_code=q.item_code AND r.site_code=q.site_code AND r.reference=q.reference AND r.reason=q.reason AND r.to_grade=q.to_grade AND r.unit_code=q.unit_code AND r.entered_quantity=q.entered_quantity AND r.base_unit=q.base_unit AND r.base_quantity=q.base_quantity AND r.ratio_numerator=q.ratio_numerator AND r.ratio_denominator=q.ratio_denominator) THEN RAISE EXCEPTION 'Invalid approval or posted regrade linkage'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER stock_regrade_approval_check BEFORE INSERT ON stock_regrade_approvals FOR EACH ROW EXECUTE FUNCTION stock_regrade_approval_validate();
CREATE TRIGGER stock_regrade_request_no_modify BEFORE UPDATE OR DELETE ON stock_regrade_requests FOR EACH ROW EXECUTE FUNCTION stock_regrade_immutable();
CREATE TRIGGER stock_regrade_request_no_truncate BEFORE TRUNCATE ON stock_regrade_requests FOR EACH STATEMENT EXECUTE FUNCTION stock_regrade_immutable();
CREATE TRIGGER stock_regrade_approval_no_modify BEFORE UPDATE OR DELETE ON stock_regrade_approvals FOR EACH ROW EXECUTE FUNCTION stock_regrade_immutable();
CREATE TRIGGER stock_regrade_approval_no_truncate BEFORE TRUNCATE ON stock_regrade_approvals FOR EACH STATEMENT EXECUTE FUNCTION stock_regrade_immutable();
COMMIT;
