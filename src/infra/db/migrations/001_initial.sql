CREATE TABLE IF NOT EXISTS records (
  id text PRIMARY KEY,
  sf_id text UNIQUE,
  portal_external_id text UNIQUE,
  type text NOT NULL CHECK (type IN ('Customer', 'Contact')),
  created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS field_state (
  record_id text NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  field text NOT NULL,
  value text,
  effective_at timestamptz NOT NULL,
  actor text NOT NULL,
  source text NOT NULL CHECK (source IN ('salesforce', 'portal')),
  version bigint NOT NULL DEFAULT 1,
  sf_value text,
  sf_seen_at timestamptz,
  PRIMARY KEY (record_id, field)
);

CREATE TABLE IF NOT EXISTS field_history (
  id bigserial PRIMARY KEY,
  record_id text NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  field text NOT NULL,
  value text,
  actor text NOT NULL,
  source text NOT NULL CHECK (source IN ('salesforce', 'portal')),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT NOW(),
  applied boolean NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outbox (
  id text PRIMARY KEY,
  record_id text NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  operation text NOT NULL CHECK (operation IN ('create', 'update')),
  fields jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'retry', 'sent', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT NOW(),
  sent_at timestamptz,
  sent_values jsonb,
  last_error text
);
