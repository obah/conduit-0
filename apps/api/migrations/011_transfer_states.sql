ALTER TABLE transfers
  ADD COLUMN kind text NOT NULL DEFAULT 'internal' CHECK (kind IN ('internal', 'payout')),
  ADD COLUMN status text NOT NULL DEFAULT 'settled'
    CHECK (status IN ('pending', 'submitted', 'settled', 'failed')),
  ADD COLUMN destination jsonb,
  ADD COLUMN provider_ref text UNIQUE,
  ADD COLUMN failure_reason text,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE transfers ALTER COLUMN kind DROP DEFAULT;
ALTER TABLE transfers ALTER COLUMN status DROP DEFAULT;
ALTER TABLE transfers ALTER COLUMN to_account_id DROP NOT NULL;

ALTER TABLE transfers ADD CONSTRAINT transfers_kind_shape CHECK (
  (kind = 'internal' AND to_account_id IS NOT NULL AND destination IS NULL AND status = 'settled')
  OR
  (kind = 'payout' AND to_account_id IS NULL AND destination IS NOT NULL)
);

CREATE TABLE transfer_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id  uuid NOT NULL REFERENCES transfers(id),
  from_status  text CHECK (from_status IN ('pending', 'submitted', 'settled', 'failed')),
  to_status    text NOT NULL CHECK (to_status IN ('pending', 'submitted', 'settled', 'failed')),
  reason       text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transfer_events_transfer_idx ON transfer_events (transfer_id, id);

CREATE TRIGGER transfer_events_no_update
  BEFORE UPDATE OR DELETE ON transfer_events
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

ALTER TABLE ledger_accounts
  ADD COLUMN account_id uuid REFERENCES accounts(id) ON DELETE RESTRICT,
  ADD COLUMN purpose text CHECK (purpose IN ('available', 'held'));

UPDATE ledger_accounts la
   SET account_id = a.id,
       purpose = 'available'
  FROM accounts a
 WHERE a.ledger_account_id = la.id;

DELETE FROM ledger_accounts la
 WHERE la.kind = 'customer'
   AND la.account_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM postings p WHERE p.ledger_account_id = la.id);

ALTER TABLE ledger_accounts
  ADD CONSTRAINT ledger_accounts_account_purpose_uniq UNIQUE (account_id, purpose),
  ADD CONSTRAINT ledger_accounts_kind_shape CHECK (
    (kind = 'system' AND code IS NOT NULL AND account_id IS NULL AND purpose IS NULL)
    OR
    (kind = 'customer' AND code IS NULL AND account_id IS NOT NULL AND purpose IS NOT NULL)
  );

INSERT INTO ledger_accounts (kind, account_id, purpose, currency)
SELECT 'customer', a.id, 'held', a.currency
  FROM accounts a
 WHERE NOT EXISTS (
   SELECT 1 FROM ledger_accounts la WHERE la.account_id = a.id AND la.purpose = 'held'
 );

GRANT UPDATE (status, provider_ref, failure_reason, updated_at) ON transfers TO conduit_app;
GRANT SELECT, INSERT ON transfer_events TO conduit_app;
