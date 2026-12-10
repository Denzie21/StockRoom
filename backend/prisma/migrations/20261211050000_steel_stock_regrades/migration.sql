BEGIN;
CREATE TABLE steel_stock_regrades (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 site_id UUID NOT NULL REFERENCES sites(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 item_code TEXT NOT NULL, site_code TEXT NOT NULL,
 created_by_id UUID NOT NULL REFERENCES team_users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 movement_id UUID NOT NULL REFERENCES stock_movements(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 reference TEXT NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 128),
 reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
 to_grade TEXT NOT NULL CHECK (to_grade IN ('SECONDS','SCRAP')),
 unit_code TEXT NOT NULL CHECK (unit_code <> 'PCS'), entered_quantity TEXT NOT NULL CHECK (entered_quantity ~ '^[0-9]{1,18}(\.[0-9]{1,12})?$'),
 base_unit TEXT NOT NULL,
 piece_count BIGINT NOT NULL CHECK (piece_count > 0),
 base_quantity DECIMAL(18,3) NOT NULL CHECK (base_quantity > 0 AND base_quantity < 'Infinity'::numeric),
 ratio_numerator BIGINT NOT NULL CHECK (ratio_numerator > 0),
 ratio_denominator BIGINT NOT NULL CHECK (ratio_denominator > 0),
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CHECK (entered_quantity::numeric * ratio_numerator = base_quantity * ratio_denominator)
);
CREATE UNIQUE INDEX steel_stock_regrades_company_id_reference_key ON steel_stock_regrades(company_id,reference);
CREATE UNIQUE INDEX steel_stock_regrades_movement_id_key ON steel_stock_regrades(movement_id);
CREATE INDEX steel_stock_regrades_company_id_product_id_site_id_idx ON steel_stock_regrades(company_id,product_id,site_id);
CREATE INDEX steel_stock_regrades_created_by_id_idx ON steel_stock_regrades(created_by_id);
CREATE FUNCTION steel_stock_regrade_validate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM products p JOIN sites s ON s.company_id=p.company_id JOIN team_users u ON u.company_id=p.company_id JOIN user_sites us ON us.user_id=u.id AND us.site_id=s.id JOIN stock_movements m ON m.id=NEW.movement_id WHERE p.id=NEW.product_id AND p.company_id=NEW.company_id AND p.code=NEW.item_code AND p.is_active AND p.tracks_pieces AND p.base_unit='KG' AND p.base_unit=NEW.base_unit AND s.id=NEW.site_id AND s.code=NEW.site_code AND s.is_active AND u.id=NEW.created_by_id AND u.is_active AND u.role='ADMINISTRATOR' AND m.company_id=NEW.company_id AND m.item_id=NEW.item_code AND m.site_id=NEW.site_code AND m.actor_id=NEW.created_by_id::text AND m.quantity=-NEW.base_quantity AND m.piece_delta=-NEW.piece_count AND ((NEW.unit_code=p.base_unit AND NEW.ratio_numerator=1 AND NEW.ratio_denominator=1) OR (NEW.unit_code<>p.base_unit AND EXISTS (SELECT 1 FROM product_units pu WHERE pu.product_id=p.id AND pu.unit_code=NEW.unit_code AND pu.numerator=NEW.ratio_numerator AND pu.denominator=NEW.ratio_denominator)))) THEN RAISE EXCEPTION 'Invalid regrade scope or movement linkage'; END IF;
 IF EXISTS (SELECT 1 FROM steel_cuts WHERE movement_id=NEW.movement_id)
 OR EXISTS (SELECT 1 FROM stock_regrades WHERE movement_id=NEW.movement_id) THEN RAISE EXCEPTION 'Movement already linked to another grading or cutting operation'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER steel_stock_regrade_check BEFORE INSERT ON steel_stock_regrades FOR EACH ROW EXECUTE FUNCTION steel_stock_regrade_validate();
CREATE FUNCTION steel_stock_regrade_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Stock regrades are append-only'; END; $$;
CREATE TRIGGER steel_stock_regrade_no_modify BEFORE UPDATE OR DELETE ON steel_stock_regrades FOR EACH ROW EXECUTE FUNCTION steel_stock_regrade_immutable();
CREATE TRIGGER steel_stock_regrade_no_truncate BEFORE TRUNCATE ON steel_stock_regrades FOR EACH STATEMENT EXECUTE FUNCTION steel_stock_regrade_immutable();
COMMIT;
