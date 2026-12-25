CREATE INDEX IF NOT EXISTS offers_rider_pending_idx
  ON offers (rider_id, expires_at)
  WHERE status = 'PENDING';
