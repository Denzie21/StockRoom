BEGIN;
-- Existing cuts remain pending: no historical catalog inference or ledger rewrite.
ALTER TABLE steel_cuts
 ADD COLUMN remainder_status TEXT NOT NULL DEFAULT 'PENDING_CLASSIFICATION',
 ADD COLUMN minimum_usable_length_mm INTEGER;
ALTER TABLE steel_cuts ADD CONSTRAINT steel_cuts_remainder_classification_check CHECK (
 (remainder_status = 'PENDING_CLASSIFICATION' AND minimum_usable_length_mm IS NULL)
 OR (minimum_usable_length_mm IS NOT NULL AND minimum_usable_length_mm IN (500, 1000) AND (
   (remainder_status = 'USABLE' AND remainder_length_mm >= minimum_usable_length_mm)
   OR (remainder_status = 'SCRAP' AND remainder_length_mm < minimum_usable_length_mm)
 ))
);
-- Derive the snapshot inside the cutting INSERT, not from the current catalog on read.
-- The existing steel_cut_validate trigger still enforces scope and ledger linkage.
CREATE FUNCTION steel_cut_classify_remainder() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE material TEXT;
BEGIN
 SELECT upper(btrim(p.category)) INTO material FROM products p
 WHERE p.id = NEW.product_id AND p.company_id = NEW.company_id;
 NEW.minimum_usable_length_mm := CASE material WHEN 'TMT' THEN 1000 WHEN 'PIPE' THEN 500 ELSE NULL END;
 NEW.remainder_status := CASE
  WHEN NEW.minimum_usable_length_mm IS NULL THEN 'PENDING_CLASSIFICATION'
  WHEN NEW.remainder_length_mm >= NEW.minimum_usable_length_mm THEN 'USABLE'
  ELSE 'SCRAP' END;
 RETURN NEW;
END;
$$;
CREATE TRIGGER steel_cut_classify_before_insert BEFORE INSERT ON steel_cuts
 FOR EACH ROW EXECUTE FUNCTION steel_cut_classify_remainder();
COMMIT;
