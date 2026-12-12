BEGIN;

CREATE TYPE "TransferStatus" AS ENUM (
    'DRAFT',
    'DISPATCHED',
    'RECEIVED'
);

ALTER TABLE transfers
    ADD COLUMN status "TransferStatus";

-- Temporarily replace the header mutation guard.
-- All changes occur in one database transaction.

DROP TRIGGER transfers_append_only ON transfers;

-- Preserve historical transfer lifecycle.

UPDATE transfers t
SET status = CASE
    WHEN EXISTS (
        SELECT 1
        FROM transfer_receipts r
        WHERE r.transfer_id = t.id
    )
    THEN 'RECEIVED'::"TransferStatus"
    ELSE 'DISPATCHED'::"TransferStatus"
END;

ALTER TABLE transfers
    ALTER COLUMN status SET NOT NULL,
    ALTER COLUMN status SET DEFAULT 'DRAFT',
    ALTER COLUMN dispatched_by_id DROP NOT NULL;

ALTER TABLE transfers
ADD CONSTRAINT transfers_lifecycle_dispatcher_check
CHECK (
    (
        status = 'DRAFT'
        AND dispatched_by_id IS NULL
        AND request_id IS NULL
    )
    OR
    (
        status IN ('DISPATCHED', 'RECEIVED')
        AND dispatched_by_id IS NOT NULL
    )
);

CREATE FUNCTION enforce_transfer_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Transfer records cannot be deleted';
    END IF;

    IF TG_OP = 'INSERT' THEN

        IF NEW.status = 'RECEIVED' THEN
            RAISE EXCEPTION
                'A transfer cannot start as received';
        END IF;

        RETURN NEW;

    END IF;

    -- Preserve every other historical header field.

    IF (
        to_jsonb(NEW) -
        ARRAY['status', 'dispatched_by_id']
    ) IS DISTINCT FROM (
        to_jsonb(OLD) -
        ARRAY['status', 'dispatched_by_id']
    ) THEN

        RAISE EXCEPTION
            'Transfer header identity is immutable';

    END IF;

    -- Draft may become dispatched exactly once.

    IF OLD.status = 'DRAFT'
       AND NEW.status = 'DISPATCHED'
       AND OLD.dispatched_by_id IS NULL
       AND NEW.dispatched_by_id IS NOT NULL
    THEN

        RETURN NEW;

    END IF;

    -- Dispatched may become received only with a receipt.

    IF OLD.status = 'DISPATCHED'
       AND NEW.status = 'RECEIVED'
       AND NEW.dispatched_by_id
           IS NOT DISTINCT FROM OLD.dispatched_by_id
    THEN

        IF NOT EXISTS (
            SELECT 1
            FROM transfer_receipts r
            WHERE r.transfer_id = OLD.id
        ) THEN

            RAISE EXCEPTION
                'Transfer receipt is required';

        END IF;

        RETURN NEW;

    END IF;

    RAISE EXCEPTION
        'Illegal transfer lifecycle transition: % to %',
        OLD.status,
        NEW.status;

END;
$$;

CREATE TRIGGER transfers_append_only
BEFORE INSERT OR UPDATE OR DELETE ON transfers
FOR EACH ROW
EXECUTE FUNCTION enforce_transfer_lifecycle();

COMMIT;