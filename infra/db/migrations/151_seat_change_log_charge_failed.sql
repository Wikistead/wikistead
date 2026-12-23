-- Migration 151: add 'charge_failed', for a failed admin-driven seat change.
ALTER TABLE seat_change_log DROP CONSTRAINT seat_change_log_outcome_check;
ALTER TABLE seat_change_log ADD CONSTRAINT seat_change_log_outcome_check
  CHECK (outcome IN ('succeeded', 'seat_floor_refused', 'accept_charge_failed', 'charge_failed'));
