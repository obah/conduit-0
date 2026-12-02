CREATE TABLE transfers (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_account_id     uuid NOT NULL REFERENCES accounts(id),
  to_account_id       uuid NOT NULL REFERENCES accounts(id),
  currency            char(3) NOT NULL,
  amount              bigint NOT NULL CHECK (amount > 0),
  requested_by        uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (from_account_id <> to_account_id)
);

CREATE INDEX transfers_from_idx ON transfers (from_account_id, created_at DESC, id DESC);
CREATE INDEX transfers_to_idx   ON transfers (to_account_id, created_at DESC, id DESC);

GRANT SELECT, INSERT ON transfers TO conduit_app;