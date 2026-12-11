CREATE TABLE withdrawals (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id),
  clearing_account_id uuid NOT NULL REFERENCES accounts(id),
  amount bigint NOT NULL CHECK (amount > 0),
  destination text NOT NULL CHECK (length(destination) > 0),
  state text NOT NULL DEFAULT 'requested' CHECK (state IN ('requested','reserved','manual_review','approved','payout_submitted','settled','released')),
  compliance_mock text NOT NULL CHECK (compliance_mock IN ('approve','reject','manual')),
  bank_mock text NOT NULL CHECK (bank_mock IN ('settled','rejected')),
  reservation_id uuid UNIQUE REFERENCES reservations(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX withdrawal_ready ON withdrawals (updated_at, id) WHERE state NOT IN ('manual_review','settled','released');
CREATE TABLE withdrawal_transitions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  withdrawal_id uuid NOT NULL REFERENCES withdrawals(id),
  from_state text NOT NULL,
  to_state text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX withdrawal_one_terminal ON withdrawal_transitions (withdrawal_id) WHERE to_state IN ('settled','released');
-- This table represents an independent bank. It is accessed through a separate
-- connection and commits independently of the withdrawal transaction.
CREATE TABLE mock_bank_payouts (
  withdrawal_id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  amount bigint NOT NULL,
  destination text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('settled','rejected')),
  created_at timestamptz NOT NULL DEFAULT now()
);
