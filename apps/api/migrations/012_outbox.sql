CREATE TABLE outbox (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic            text NOT NULL,                
  aggregate_id     uuid NOT NULL,                 -- the transfer id
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  attempts         int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  locked_until     timestamptz,
  locked_by        text,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  processed_at     timestamptz,
  UNIQUE (topic, aggregate_id)                    
);

CREATE INDEX outbox_due_idx ON outbox (next_attempt_at, id) WHERE status = 'pending';

GRANT SELECT, INSERT, UPDATE ON outbox TO conduit_app;