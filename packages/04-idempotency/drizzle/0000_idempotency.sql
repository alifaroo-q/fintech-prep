-- A claim is invisible until its response and effect commit together.
CREATE TABLE idempotency_results (
  caller_id text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('reserve', 'settle')),
  idempotency_key text NOT NULL,
  status integer,
  body jsonb,
  PRIMARY KEY (caller_id, operation, idempotency_key),
  CHECK ((status IS NULL) = (body IS NULL))
);
-- Prevent application bugs from committing an incomplete claim.
CREATE FUNCTION idempotency_complete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM idempotency_results WHERE caller_id = NEW.caller_id AND operation = NEW.operation AND idempotency_key = NEW.idempotency_key AND status IS NULL) THEN
    RAISE EXCEPTION 'idempotency result incomplete';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER idempotency_complete_trigger AFTER INSERT OR UPDATE ON idempotency_results
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION idempotency_complete();
GRANT SELECT, INSERT ON idempotency_results TO ledger_app;
GRANT UPDATE (status, body) ON idempotency_results TO ledger_app;
