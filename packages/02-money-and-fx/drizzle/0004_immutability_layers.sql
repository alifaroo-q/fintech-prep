-- Layer 1 (by construction): dedicated application role with no UPDATE, DELETE, or TRUNCATE.
-- Table owner (ledger) retains ownership for migrations; ledger_app can only SELECT and INSERT.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledger_app') THEN
    CREATE ROLE ledger_app LOGIN PASSWORD 'ledger_app';
  END IF;
END $$;
--> statement-breakpoint
REVOKE ALL ON accounts, transactions, entries FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO ledger_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON accounts, transactions, entries TO ledger_app;
--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ledger_app;
--> statement-breakpoint
-- Layer 3 (post-factum): tamper-evident hash chain over committed transactions.
-- Callers cannot supply chain_seq, prev_hash, or hash on INSERT; only the deferred
-- seal trigger populates them at COMMIT after balance checks pass.
CREATE FUNCTION reject_supplied_chain_fields() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.chain_seq IS NOT NULL OR NEW.prev_hash IS NOT NULL OR NEW.hash IS NOT NULL THEN
    RAISE EXCEPTION 'chain_seq, prev_hash, and hash are managed by the ledger'
      USING ERRCODE = 'LG003';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER transactions_no_supplied_chain BEFORE INSERT ON transactions
  FOR EACH ROW EXECUTE FUNCTION reject_supplied_chain_fields();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION reject_ledger_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Nested IFs so plpgsql never resolves transactions-only columns on entries.
  IF TG_TABLE_NAME = 'transactions' THEN
    IF TG_OP = 'UPDATE' THEN
      -- Allow only the one-time hash-chain seal at COMMIT (NULL -> non-NULL) when
      -- all business columns remain identical.
      IF OLD.hash IS NULL AND NEW.hash IS NOT NULL
         AND OLD.chain_seq IS NULL AND NEW.chain_seq IS NOT NULL
         AND OLD.prev_hash IS NULL AND NEW.prev_hash IS NOT NULL
         AND NEW.id = OLD.id
         AND NEW.description = OLD.description
         AND NEW.value_at = OLD.value_at
         AND NEW.booked_at = OLD.booked_at
         AND NEW.reverses_transaction_id IS NOT DISTINCT FROM OLD.reverses_transaction_id
      THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;

  RAISE EXCEPTION '% on % is forbidden: the ledger is append-only', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'LG002';
END $$;
--> statement-breakpoint
-- Runs at COMMIT after transactions_balanced (alphabetically 's' < 't'? Wait:
-- 'transactions_balanced' < 'transactions_seal_hash', so balance check runs first).
-- SECURITY DEFINER lets ledger_app seal rows without granting it UPDATE on transactions.
CREATE FUNCTION seal_transaction_hash() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_last_seq bigint;
  v_next_seq bigint;
  v_prev_hash text;
  v_entries_str text;
  v_desc_hash text;
  v_payload text;
  v_hash text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('transactions_hash_chain'));

  SELECT chain_seq, hash
    INTO v_last_seq, v_prev_hash
    FROM transactions
   WHERE chain_seq IS NOT NULL
   ORDER BY chain_seq DESC
   LIMIT 1;

  v_next_seq := coalesce(v_last_seq, 0) + 1;
  v_prev_hash := coalesce(v_prev_hash, repeat('0', 64));

  SELECT string_agg(account_id::text || ':' || direction::text || ':' || amount::text, ',' ORDER BY id ASC)
    INTO v_entries_str
    FROM entries
   WHERE transaction_id = NEW.id;

  v_desc_hash := encode(sha256(convert_to(NEW.description, 'UTF8')), 'hex');

  v_payload := v_prev_hash
    || '|' || v_next_seq::text
    || '|' || NEW.id::text
    || '|' || v_desc_hash
    || '|' || to_char(NEW.value_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    || '|' || to_char(NEW.booked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    || '|' || coalesce(NEW.reverses_transaction_id::text, '')
    || '|' || coalesce(v_entries_str, '');

  v_hash := encode(sha256(convert_to(v_payload, 'UTF8')), 'hex');

  UPDATE transactions
     SET chain_seq = v_next_seq,
         prev_hash = v_prev_hash,
         hash = v_hash
   WHERE id = NEW.id;

  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER transactions_seal_hash
  AFTER INSERT ON transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION seal_transaction_hash();
