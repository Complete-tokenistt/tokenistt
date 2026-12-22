ALTER TABLE breaker_trips
  ADD COLUMN IF NOT EXISTS expected_behavior boolean;
