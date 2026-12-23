-- Migration 150: add 'accept_charge_failed', for when buying the seat needed by an accepted invite
-- fails.
ALTER TABLE seat_change_log DROP CONSTRAINT seat_change_log_outcome_check;
ALTER TABLE seat_change_log ADD CONSTRAINT seat_change_log_outcome_check
  CHECK (outcome IN ('succeeded', 'seat_floor_refused', 'accept_charge_failed'));
