ALTER TABLE offers
  ADD COLUMN IF NOT EXISTS distance_m double precision;

ALTER TABLE payment_events
  ADD COLUMN IF NOT EXISTS event_type text,
  ADD COLUMN IF NOT EXISTS status text;
