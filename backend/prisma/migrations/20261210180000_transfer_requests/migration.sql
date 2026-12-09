BEGIN;
CREATE TABLE "transfer_requests" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "company_id" UUID NOT NULL REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "source_site_id" UUID NOT NULL REFERENCES "sites"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "destination_site_id" UUID NOT NULL REFERENCES "sites"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "source_code" TEXT NOT NULL,
  "destination_code" TEXT NOT NULL,
  "requested_by_id" UUID NOT NULL REFERENCES "team_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "transfer_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "transfer_requests_distinct_sites" CHECK (source_site_id <> destination_site_id AND source_code <> destination_code)
);
CREATE INDEX "transfer_requests_company_id_idx" ON "transfer_requests"("company_id");
CREATE INDEX "transfer_requests_source_site_id_idx" ON "transfer_requests"("source_site_id");
CREATE INDEX "transfer_requests_destination_site_id_idx" ON "transfer_requests"("destination_site_id");
CREATE INDEX "transfer_requests_requested_by_id_idx" ON "transfer_requests"("requested_by_id");
CREATE TABLE "transfer_request_lines" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "request_id" UUID NOT NULL REFERENCES "transfer_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "product_id" UUID NOT NULL REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "item_code" TEXT NOT NULL,
  "unit_code" TEXT NOT NULL,
  "entered_quantity" TEXT NOT NULL,
  "base_unit" TEXT NOT NULL,
  "numerator" BIGINT NOT NULL,
  "denominator" BIGINT NOT NULL,
  "requested_base_quantity" DECIMAL(18,3) NOT NULL,
  CONSTRAINT "transfer_request_lines_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "transfer_request_lines_positive" CHECK (numerator > 0 AND denominator > 0 AND requested_base_quantity <> 'NaN'::numeric AND requested_base_quantity > 0)
);
CREATE UNIQUE INDEX "transfer_request_lines_request_id_product_id_key" ON "transfer_request_lines"("request_id","product_id");
CREATE INDEX "transfer_request_lines_product_id_idx" ON "transfer_request_lines"("product_id");
ALTER TABLE "transfers" ADD COLUMN "request_id" UUID;
CREATE UNIQUE INDEX "transfers_request_id_key" ON "transfers"("request_id");
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "transfer_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE FUNCTION deny_transfer_request_mutation() RETURNS TRIGGER AS $$
BEGIN RAISE EXCEPTION 'Transfer request audit records are append-only'; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER transfer_requests_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON transfer_requests FOR EACH STATEMENT EXECUTE FUNCTION deny_transfer_request_mutation();
CREATE TRIGGER transfer_request_lines_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON transfer_request_lines FOR EACH STATEMENT EXECUTE FUNCTION deny_transfer_request_mutation();
CREATE FUNCTION validate_transfer_request_scope() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sites s JOIN sites d ON d.id = NEW.destination_site_id JOIN team_users u ON u.id = NEW.requested_by_id JOIN user_sites us ON us.user_id = u.id AND us.site_id = d.id WHERE s.id = NEW.source_site_id AND s.company_id = NEW.company_id AND d.company_id = NEW.company_id AND u.company_id = NEW.company_id AND s.code = NEW.source_code AND d.code = NEW.destination_code AND s.is_active AND d.is_active AND u.is_active AND u.role IN ('SHOWROOM_MANAGER','SHOWROOM_STAFF')) THEN RAISE EXCEPTION 'Invalid request scope'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER transfer_request_scope_validate BEFORE INSERT ON transfer_requests FOR EACH ROW EXECUTE FUNCTION validate_transfer_request_scope();
CREATE FUNCTION validate_transfer_request_line_scope() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM transfer_requests r JOIN products p ON p.id = NEW.product_id AND p.company_id = r.company_id WHERE r.id = NEW.request_id AND p.code = NEW.item_code AND p.base_unit = NEW.base_unit AND p.is_active AND NOT p.tracks_pieces) THEN RAISE EXCEPTION 'Invalid request product scope'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER transfer_request_line_scope_validate BEFORE INSERT ON transfer_request_lines FOR EACH ROW EXECUTE FUNCTION validate_transfer_request_line_scope();
CREATE FUNCTION validate_transfer_request_link() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.request_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transfer_requests r WHERE r.id = NEW.request_id AND r.company_id = NEW.company_id AND r.source_site_id = NEW.source_site_id AND r.destination_site_id = NEW.destination_site_id AND r.source_code = NEW.source_code AND r.destination_code = NEW.destination_code) THEN RAISE EXCEPTION 'Transfer does not match request scope'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER transfer_request_link_validate BEFORE INSERT ON transfers FOR EACH ROW EXECUTE FUNCTION validate_transfer_request_link();
CREATE FUNCTION validate_request_dispatch_line() RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM transfers t WHERE t.id = NEW.transfer_id AND t.request_id IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM transfers t JOIN transfer_request_lines r ON r.request_id = t.request_id WHERE t.id = NEW.transfer_id AND r.product_id = NEW.product_id AND r.item_code = NEW.item_code AND r.base_unit = NEW.base_unit AND r.unit_code = NEW.unit_code AND r.entered_quantity = NEW.entered_quantity AND r.numerator = NEW.numerator AND r.denominator = NEW.denominator AND r.requested_base_quantity = NEW.dispatched_base_quantity AND NEW.dispatched_piece_count IS NULL) THEN RAISE EXCEPTION 'Dispatch does not match saved request line'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER request_dispatch_line_validate BEFORE INSERT ON transfer_lines FOR EACH ROW EXECUTE FUNCTION validate_request_dispatch_line();
COMMIT;
