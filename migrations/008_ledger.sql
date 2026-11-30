
CREATE TABLE ledger_accounts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN ('customer', 'system')),
  code       text UNIQUE,                       -- system accounts only, e.g. 'world:CAD'
  currency   char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, currency),                        -- lets postings check currency with a foreign key
  CHECK ((kind = 'system') = (code IS NOT NULL))
);

ALTER TABLE accounts
  ADD COLUMN ledger_account_id uuid UNIQUE REFERENCES ledger_accounts(id);

CREATE TABLE journal_entries (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  description  text NOT NULL,
  external_ref text UNIQUE,                     -- e.g. transfer id or provider event id; blocks double-posting
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE postings (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id          uuid NOT NULL REFERENCES journal_entries(id),
  ledger_account_id uuid NOT NULL,
  currency          char(3) NOT NULL,
  amount            bigint NOT NULL CHECK (amount <> 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (ledger_account_id, currency)
    REFERENCES ledger_accounts (id, currency)  
);

CREATE INDEX postings_account_idx ON postings (ledger_account_id, created_at DESC, id DESC);
CREATE INDEX postings_entry_idx   ON postings (entry_id);

CREATE FUNCTION check_entry_balanced() RETURNS trigger AS $$
BEGIN
  IF (SELECT count(*) FROM postings WHERE entry_id = NEW.entry_id) < 2 THEN
    RAISE EXCEPTION 'entry % has fewer than 2 postings', NEW.entry_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM postings WHERE entry_id = NEW.entry_id
    GROUP BY currency HAVING sum(amount) <> 0
  ) THEN
    RAISE EXCEPTION 'entry % does not sum to zero', NEW.entry_id;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER postings_balanced
  AFTER INSERT ON postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_entry_balanced();

CREATE FUNCTION forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER postings_no_update   BEFORE UPDATE OR DELETE ON postings        FOR EACH ROW       EXECUTE FUNCTION forbid_change();
CREATE TRIGGER postings_no_truncate BEFORE TRUNCATE         ON postings        FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
CREATE TRIGGER entries_no_update    BEFORE UPDATE OR DELETE ON journal_entries FOR EACH ROW       EXECUTE FUNCTION forbid_change();
CREATE TRIGGER entries_no_truncate  BEFORE TRUNCATE         ON journal_entries FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

INSERT INTO ledger_accounts (kind, code, currency)
SELECT 'system', k || ':' || c, c
FROM unnest(ARRAY['world', 'provider_clearing', 'fees']) k,
     unnest(ARRAY['CAD', 'USD', 'NGN']) c;