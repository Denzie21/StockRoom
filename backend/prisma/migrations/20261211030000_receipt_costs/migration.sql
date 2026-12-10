BEGIN;
CREATE TABLE receipt_costs (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 receipt_line_id UUID NOT NULL REFERENCES receipt_lines(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 total_cost_inr DECIMAL(18,2) NOT NULL CHECK (total_cost_inr >= 0 AND total_cost_inr < 'Infinity'::numeric),
 invoice_reference TEXT NOT NULL CHECK (length(btrim(invoice_reference)) BETWEEN 1 AND 200),
 recorded_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 recorded_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX receipt_costs_receipt_line_id_key ON receipt_costs(receipt_line_id);
CREATE INDEX receipt_costs_company_id_idx ON receipt_costs(company_id);
CREATE INDEX receipt_costs_recorded_by_id_idx ON receipt_costs(recorded_by_id);
CREATE FUNCTION receipt_cost_validate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (
  SELECT 1 FROM receipt_lines l
  JOIN receipts r ON r.id=l.receipt_id
  JOIN purchase_orders po ON po.id=r.purchase_order_id
  JOIN purchase_order_lines pol ON pol.id=l.purchase_order_line_id AND pol.purchase_order_id=po.id
  JOIN products p ON p.id=pol.product_id AND p.company_id=po.company_id
  JOIN sites s ON s.id=po.destination_site_id AND s.company_id=po.company_id AND s.is_active
  JOIN stock_movements m ON m.id=l.movement_id AND m.company_id=po.company_id
  JOIN team_users u ON u.id=NEW.recorded_by_id AND u.company_id=po.company_id AND u.is_active AND u.role='ADMINISTRATOR'
  JOIN user_sites us ON us.user_id=u.id AND us.site_id=s.id
  WHERE l.id=NEW.receipt_line_id AND po.company_id=NEW.company_id
 ) THEN RAISE EXCEPTION 'Invalid receipt cost scope or site authorization'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER receipt_cost_check BEFORE INSERT ON receipt_costs FOR EACH ROW EXECUTE FUNCTION receipt_cost_validate();
CREATE FUNCTION receipt_cost_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Receipt costs are append-only'; END; $$;
CREATE TRIGGER receipt_cost_no_modify BEFORE UPDATE OR DELETE ON receipt_costs FOR EACH ROW EXECUTE FUNCTION receipt_cost_immutable();
CREATE TRIGGER receipt_cost_no_truncate BEFORE TRUNCATE ON receipt_costs FOR EACH STATEMENT EXECUTE FUNCTION receipt_cost_immutable();
CREATE INDEX stock_regrades_company_id_created_at_idx ON stock_regrades(company_id,created_at);
COMMIT;
