-- Applied after module 01's migrations. Holds are operational state, not ledger entries.
CREATE TABLE reservations (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  amount bigint NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'expired', 'settled')),
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  capture_transaction_id uuid UNIQUE REFERENCES transactions(id),
  CHECK ((status = 'settled') = (capture_transaction_id IS NOT NULL)),
  CHECK ((status = 'active') = (resolved_at IS NULL))
);
CREATE INDEX reservations_active_account ON reservations(account_id) WHERE status = 'active';
-- The ledger application role has no UPDATE privilege on accounts. Lock through
-- a narrowly scoped definer function rather than granting account mutation rights.
CREATE FUNCTION lock_reservation_customer(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_type account_type;
BEGIN
  SELECT type INTO v_type FROM accounts WHERE id = p_id FOR UPDATE;
  IF v_type IS DISTINCT FROM 'liability'::account_type THEN
    RAISE EXCEPTION 'customer must be a liability account';
  END IF;
END $$;
REVOKE ALL ON FUNCTION lock_reservation_customer(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lock_reservation_customer(uuid) TO ledger_app;
GRANT SELECT, INSERT ON reservations TO ledger_app;
GRANT UPDATE (status, resolved_at, capture_transaction_id) ON reservations TO ledger_app;
