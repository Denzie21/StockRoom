BEGIN;

ALTER TABLE stock_movements
  ADD COLUMN movement_type TEXT NOT NULL
    DEFAULT 'LEGACY_UNCLASSIFIED',
  ADD COLUMN reason_code TEXT,
  ADD COLUMN reason_note TEXT,
  ADD COLUMN reversal_of_id UUID;

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_reversal_of_id_key
    UNIQUE (reversal_of_id);

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_reversal_of_id_fkey
    FOREIGN KEY (reversal_of_id)
    REFERENCES stock_movements(id)
    ON DELETE RESTRICT
    ON UPDATE CASCADE;

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_valid_movement_type
  CHECK (
    movement_type IN (
      'LEGACY_UNCLASSIFIED',
      'MANUAL_IN',
      'MANUAL_OUT',
      'REVERSAL',
      'RECEIPT',
      'TRANSFER_OUT',
      'TRANSFER_IN',
      'COUNT_ADJUSTMENT',
      'STEEL_CUT',
      'REGRADE',
      'OPENING_STOCK'
    )
  );

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_manual_direction
  CHECK (
    (movement_type <> 'MANUAL_IN' OR quantity > 0)
    AND
    (movement_type <> 'MANUAL_OUT' OR quantity < 0)
  );

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_reversal_reference
  CHECK (
    (
      movement_type = 'REVERSAL'
      AND reversal_of_id IS NOT NULL
      AND reversal_of_id <> id
    )
    OR
    (
      movement_type <> 'REVERSAL'
      AND reversal_of_id IS NULL
    )
  );

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_manual_reason
  CHECK (
    movement_type NOT IN ('MANUAL_IN', 'MANUAL_OUT')
    OR (
      reason_code IS NOT NULL
      AND reason_code IN (
        'STOCK_RECEIVED',
        'STOCK_ISSUED',
        'ENTRY_ERROR',
        'OTHER'
      )
    )
  );

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_reason_note_length
  CHECK (
    reason_note IS NULL
    OR char_length(reason_note) <= 1000
  );

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_other_reason_note
  CHECK (
    reason_code IS DISTINCT FROM 'OTHER'
    OR (
      reason_note IS NOT NULL
      AND length(btrim(reason_note)) > 0
    )
  );

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_reversal_reason
  CHECK (
    movement_type <> 'REVERSAL'
    OR (
      reason_code IS NOT NULL
      AND reason_code = 'ENTRY_ERROR'
      AND reason_note IS NOT NULL
      AND length(btrim(reason_note)) > 0
    )
  );

CREATE FUNCTION stock_movement_validate_reversal()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  original stock_movements%ROWTYPE;
BEGIN

  IF NEW.movement_type <> 'REVERSAL' THEN
    RETURN NEW;
  END IF;

  SELECT *
  INTO original
  FROM stock_movements
  WHERE id = NEW.reversal_of_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Original movement not found';
  END IF;

  IF original.movement_type NOT IN (
    'MANUAL_IN',
    'MANUAL_OUT'
  ) THEN
    RAISE EXCEPTION 'Movement is not eligible for manual reversal';
  END IF;

  IF NEW.company_id IS NULL
     OR original.company_id IS DISTINCT FROM NEW.company_id
     OR original.item_id IS DISTINCT FROM NEW.item_id
     OR original.site_id IS DISTINCT FROM NEW.site_id
  THEN
    RAISE EXCEPTION 'Reversal scope must match original movement';
  END IF;

  IF NEW.quantity <> -original.quantity THEN
    RAISE EXCEPTION 'Reversal quantity must compensate original movement';
  END IF;

  IF original.piece_delta IS NOT NULL
     OR NEW.piece_delta IS NOT NULL
  THEN
    RAISE EXCEPTION 'Dual-tracked reversals require a dedicated workflow';
  END IF;

  RETURN NEW;

END;
$$;

CREATE TRIGGER stock_movement_reversal_validate
BEFORE INSERT ON stock_movements
FOR EACH ROW
EXECUTE FUNCTION stock_movement_validate_reversal();

COMMIT;