ALTER TABLE records
  ADD COLUMN IF NOT EXISTS initial_sync_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS initial_sync_error text;

ALTER TABLE outbox
  ADD COLUMN IF NOT EXISTS lease_owner text,
  ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;

UPDATE outbox
SET status = 'retry',
    next_attempt_at = NOW(),
    last_error = 'requeued during lease migration'
WHERE status = 'sending' AND lease_expires_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_records_initial_sync_pending
  ON records (created_at, id)
  WHERE initial_sync_pending = true;

CREATE INDEX IF NOT EXISTS idx_outbox_active_lease
  ON outbox (status, lease_expires_at, record_id);

CREATE INDEX IF NOT EXISTS idx_outbox_status_record
  ON outbox (status, record_id);

CREATE TABLE IF NOT EXISTS sync_state (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sf_rate_limit (
  id smallint PRIMARY KEY CHECK (id = 1),
  next_allowed_at timestamptz NOT NULL,
  requests_per_second double precision
);

INSERT INTO sf_rate_limit (id, next_allowed_at)
VALUES (1, NOW())
ON CONFLICT (id) DO NOTHING;
