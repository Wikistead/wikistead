-- Migration 185: add 'payment_pending'. Seat increases use `pending_if_incomplete`, so an unpaid
-- invoice (3DS or decline) leaves the change pending until paid.
ALTER TABLE seat_change_log DROP CONSTRAINT seat_change_log_outcome_check;
ALTER TABLE seat_change_log ADD CONSTRAINT seat_change_log_outcome_check
  CHECK (outcome IN ('succeeded', 'seat_floor_refused', 'accept_charge_failed', 'charge_failed', 'payment_pending'));
