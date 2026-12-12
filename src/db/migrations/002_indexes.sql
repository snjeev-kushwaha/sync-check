CREATE INDEX IF NOT EXISTS idx_records_sf_id ON records(sf_id);
CREATE INDEX IF NOT EXISTS idx_records_portal_external_id ON records(portal_external_id);

CREATE INDEX IF NOT EXISTS idx_field_history_record_field_time
  ON field_history(record_id, field, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_field_history_actor
  ON field_history(actor);

CREATE INDEX IF NOT EXISTS idx_outbox_ready
  ON outbox(status, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS idx_outbox_record_status
  ON outbox(record_id, status);
