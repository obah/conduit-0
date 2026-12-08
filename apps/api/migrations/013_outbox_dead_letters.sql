ALTER TABLE outbox DROP CONSTRAINT outbox_status_check;
ALTER TABLE outbox ADD CONSTRAINT outbox_status_check CHECK (status IN ('pending', 'done', 'dead'));

CREATE TABLE outbox_dead_letters (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  outbox_id     bigint NOT NULL REFERENCES outbox(id),
  topic         text NOT NULL,
  aggregate_id  uuid NOT NULL,
  payload       jsonb NOT NULL,
  attempts      int NOT NULL,
  last_error    text,
  dead_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  resolution    text
);

CREATE INDEX outbox_dead_letters_open_idx
  ON outbox_dead_letters (dead_at) WHERE resolved_at IS NULL;
CREATE UNIQUE INDEX outbox_dead_letters_open_outbox_uniq
  ON outbox_dead_letters (outbox_id) WHERE resolved_at IS NULL;

GRANT SELECT, INSERT ON outbox_dead_letters TO conduit_app;
GRANT UPDATE (resolved_at, resolution) ON outbox_dead_letters TO conduit_app;
