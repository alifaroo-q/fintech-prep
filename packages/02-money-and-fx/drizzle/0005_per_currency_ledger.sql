-- Controlled ISO 4217 currency registry enforced inside PostgreSQL.
CREATE TABLE "currencies" (
  "code" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "exponent" smallint NOT NULL,
  CONSTRAINT "currencies_exponent_range" CHECK ("exponent" >= 0 AND "exponent" <= 6)
);
--> statement-breakpoint
INSERT INTO "currencies" ("code", "name", "exponent") VALUES
  ('USD', 'US Dollar', 2),
  ('EUR', 'Euro', 2),
  ('GBP', 'Pound Sterling', 2),
  ('PKR', 'Pakistani Rupee', 2),
  ('JPY', 'Japanese Yen', 0),
  ('KWD', 'Kuwaiti Dinar', 3),
  ('CHF', 'Swiss Franc', 2),
  ('AED', 'UAE Dirham', 2);
--> statement-breakpoint
-- Each account belongs to a single currency; composite UNIQUE(id, currency) lets entries
-- enforce at the FK boundary that every entry currency matches its account's currency.
ALTER TABLE "accounts" ADD COLUMN "currency" text NOT NULL REFERENCES "currencies"("code");
--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_id_currency_unique" UNIQUE ("id", "currency");
--> statement-breakpoint
ALTER TABLE "entries" ADD COLUMN "currency" text NOT NULL REFERENCES "currencies"("code");
--> statement-breakpoint
ALTER TABLE "entries" ADD CONSTRAINT "entries_account_currency_fk"
  FOREIGN KEY ("account_id", "currency") REFERENCES "accounts"("id", "currency");
--> statement-breakpoint
CREATE INDEX "entries_transaction_currency_idx" ON "entries" USING btree ("transaction_id", "currency");
--> statement-breakpoint
-- Audit trail for FX conversions: directional quote, reference rate + source + time, rounding mode.
CREATE TABLE "fx_conversions" (
  "transaction_id" uuid PRIMARY KEY NOT NULL REFERENCES "transactions"("id"),
  "from_currency" text NOT NULL REFERENCES "currencies"("code"),
  "to_currency" text NOT NULL REFERENCES "currencies"("code"),
  "paid_amount" bigint NOT NULL,
  "received_amount" bigint NOT NULL,
  "quoted_rate_num" bigint NOT NULL,
  "quoted_rate_den" bigint NOT NULL,
  "quote_direction" text NOT NULL,
  "quote_source" text NOT NULL,
  "quoted_at" timestamp with time zone NOT NULL,
  "reference_rate_num" bigint NOT NULL,
  "reference_rate_den" bigint NOT NULL,
  "reference_source" text NOT NULL,
  "reference_quoted_at" timestamp with time zone NOT NULL,
  "rounding_mode" text NOT NULL,
  CONSTRAINT "fx_conversions_positive_amounts" CHECK ("paid_amount" > 0 AND "received_amount" > 0),
  CONSTRAINT "fx_conversions_positive_rates" CHECK (
    "quoted_rate_num" > 0 AND "quoted_rate_den" > 0 AND "reference_rate_num" > 0 AND "reference_rate_den" > 0
  ),
  CONSTRAINT "fx_conversions_distinct_currencies" CHECK ("from_currency" <> "to_currency")
);
--> statement-breakpoint
CREATE TRIGGER fx_conversions_append_only BEFORE UPDATE OR DELETE ON fx_conversions
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER fx_conversions_no_truncate BEFORE TRUNCATE ON fx_conversions
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
REVOKE ALL ON currencies, fx_conversions FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON currencies TO ledger_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON fx_conversions TO ledger_app;
--> statement-breakpoint
-- Extend balance trigger: every transaction must have >= 2 legs AND balance to 0
-- independently in EVERY currency present in the transaction.
CREATE OR REPLACE FUNCTION assert_transaction_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tx_id uuid;
  total_legs bigint;
  unbalanced record;
BEGIN
  IF TG_TABLE_NAME = 'entries' THEN
    tx_id := NEW.transaction_id;
  ELSE
    tx_id := NEW.id;
  END IF;

  SELECT count(*) INTO total_legs
    FROM entries
   WHERE transaction_id = tx_id;

  IF total_legs < 2 THEN
    RAISE EXCEPTION 'transaction % has fewer than 2 entries (%)', tx_id, total_legs
      USING ERRCODE = 'LG001';
  END IF;

  SELECT currency,
         count(*) AS leg_count,
         coalesce(sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END), 0) AS net
    INTO unbalanced
    FROM entries
   WHERE transaction_id = tx_id
   GROUP BY currency
  HAVING count(*) < 2
      OR coalesce(sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END), 0) <> 0
   LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'transaction % is unbalanced in currency %: % entries, debits - credits = %',
      tx_id, unbalanced.currency, unbalanced.leg_count, unbalanced.net
      USING ERRCODE = 'LG001';
  END IF;

  RETURN NULL;
END $$;
--> statement-breakpoint
-- Include `currency` in the tamper-evident hash chain payload.
CREATE OR REPLACE FUNCTION seal_transaction_hash() RETURNS trigger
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

  SELECT string_agg(
           account_id::text || ':' || currency || ':' || direction::text || ':' || amount::text,
           ',' ORDER BY id ASC
         )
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
