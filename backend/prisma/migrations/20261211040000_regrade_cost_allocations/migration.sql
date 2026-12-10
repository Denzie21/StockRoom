BEGIN;
CREATE TABLE regrade_cost_allocations (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 regrade_id UUID NOT NULL REFERENCES stock_regrades(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 recorded_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 evidence_reference TEXT NOT NULL CHECK(length(btrim(evidence_reference)) BETWEEN 1 AND 200),
 reason TEXT NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
 recorded_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX regrade_cost_allocations_regrade_id_key ON regrade_cost_allocations(regrade_id);
CREATE INDEX regrade_cost_allocations_company_id_recorded_at_idx ON regrade_cost_allocations(company_id,recorded_at);
CREATE INDEX regrade_cost_allocations_recorded_by_id_idx ON regrade_cost_allocations(recorded_by_id);
CREATE TABLE regrade_cost_allocation_lines (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 allocation_id UUID NOT NULL REFERENCES regrade_cost_allocations(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 receipt_line_id UUID NOT NULL REFERENCES receipt_lines(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 base_quantity DECIMAL(18,3) NOT NULL CHECK(base_quantity>0 AND base_quantity<'Infinity'::numeric),
 acquisition_cost_inr DECIMAL(18,2) NOT NULL CHECK(acquisition_cost_inr>=0 AND acquisition_cost_inr<'Infinity'::numeric)
);
CREATE UNIQUE INDEX regrade_cost_allocation_lines_allocation_id_receipt_line_id_key ON regrade_cost_allocation_lines(allocation_id,receipt_line_id);
CREATE INDEX regrade_cost_allocation_lines_receipt_line_id_idx ON regrade_cost_allocation_lines(receipt_line_id);
CREATE FUNCTION regrade_cost_header_validate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.recorded_at := clock_timestamp();
 IF NOT EXISTS(SELECT 1 FROM stock_regrades r JOIN sites s ON s.id=r.site_id AND s.company_id=r.company_id AND s.is_active JOIN team_users u ON u.id=NEW.recorded_by_id AND u.company_id=r.company_id AND u.is_active AND u.role='ADMINISTRATOR' JOIN user_sites us ON us.user_id=u.id AND us.site_id=s.id WHERE r.id=NEW.regrade_id AND r.company_id=NEW.company_id AND r.created_at<=NEW.recorded_at) THEN RAISE EXCEPTION 'Invalid allocation scope or authorization'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER regrade_cost_header_check BEFORE INSERT ON regrade_cost_allocations FOR EACH ROW EXECUTE FUNCTION regrade_cost_header_validate();
CREATE FUNCTION regrade_cost_line_validate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE receipt_qty numeric; receipt_cost numeric; used_qty numeric; used_cost numeric; cost_id uuid;
BEGIN
 -- ReadCommitted is required for a fresh budget read after the receipt lock.
 IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'Allocation requires read committed isolation'; END IF;
 SELECT c.id,l.received_base_quantity,c.total_cost_inr INTO cost_id,receipt_qty,receipt_cost
 FROM regrade_cost_allocations a JOIN stock_regrades g ON g.id=a.regrade_id AND g.company_id=a.company_id
 JOIN receipt_lines l ON l.id=NEW.receipt_line_id
 JOIN receipts r ON r.id=l.receipt_id JOIN purchase_orders po ON po.id=r.purchase_order_id AND po.company_id=a.company_id AND po.destination_site_id=g.site_id
 JOIN purchase_order_lines pol ON pol.id=l.purchase_order_line_id AND pol.purchase_order_id=po.id AND pol.product_id=g.product_id
 JOIN receipt_costs c ON c.receipt_line_id=l.id AND c.company_id=a.company_id
 JOIN stock_movements m ON m.id=l.movement_id AND m.company_id=a.company_id
 WHERE a.id=NEW.allocation_id AND l.base_unit=g.base_unit AND r.created_at<=g.created_at AND c.recorded_at<=a.recorded_at
 FOR UPDATE OF c;
 IF NOT FOUND THEN RAISE EXCEPTION 'Invalid or uncosted receipt allocation'; END IF;
 SELECT COALESCE(SUM(base_quantity),0),COALESCE(SUM(acquisition_cost_inr),0) INTO used_qty,used_cost FROM regrade_cost_allocation_lines WHERE receipt_line_id=NEW.receipt_line_id;
 IF NEW.base_quantity<=0 OR NEW.base_quantity>receipt_qty-used_qty THEN RAISE EXCEPTION 'Receipt allocation quantity exceeded'; END IF;
 -- Cumulative rounding allocates the final penny exactly when the receipt budget is exhausted.
 NEW.acquisition_cost_inr := round(receipt_cost*(used_qty+NEW.base_quantity)/receipt_qty,2)-used_cost;
 RETURN NEW;
END; $$;
CREATE TRIGGER regrade_cost_line_check BEFORE INSERT ON regrade_cost_allocation_lines FOR EACH ROW EXECUTE FUNCTION regrade_cost_line_validate();
CREATE FUNCTION regrade_cost_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_id uuid; expected numeric; actual numeric;
BEGIN
 IF TG_TABLE_NAME='regrade_cost_allocations' THEN target_id:=NEW.id; ELSE target_id:=NEW.allocation_id; END IF;
 SELECT g.base_quantity INTO expected FROM regrade_cost_allocations a JOIN stock_regrades g ON g.id=a.regrade_id WHERE a.id=target_id;
 SELECT COALESCE(SUM(base_quantity),0) INTO actual FROM regrade_cost_allocation_lines WHERE allocation_id=target_id;
 IF expected IS NULL OR expected<>actual THEN RAISE EXCEPTION 'Allocation must reconcile to complete regrade quantity'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER regrade_cost_header_complete AFTER INSERT ON regrade_cost_allocations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION regrade_cost_complete();
CREATE CONSTRAINT TRIGGER regrade_cost_line_complete AFTER INSERT ON regrade_cost_allocation_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION regrade_cost_complete();
CREATE TRIGGER regrade_cost_header_no_modify BEFORE UPDATE OR DELETE ON regrade_cost_allocations FOR EACH ROW EXECUTE FUNCTION receipt_cost_immutable();
CREATE TRIGGER regrade_cost_header_no_truncate BEFORE TRUNCATE ON regrade_cost_allocations FOR EACH STATEMENT EXECUTE FUNCTION receipt_cost_immutable();
CREATE TRIGGER regrade_cost_line_no_modify BEFORE UPDATE OR DELETE ON regrade_cost_allocation_lines FOR EACH ROW EXECUTE FUNCTION receipt_cost_immutable();
CREATE TRIGGER regrade_cost_line_no_truncate BEFORE TRUNCATE ON regrade_cost_allocation_lines FOR EACH STATEMENT EXECUTE FUNCTION receipt_cost_immutable();
COMMIT;
