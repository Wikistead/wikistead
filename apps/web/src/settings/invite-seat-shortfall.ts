// Display-only seat estimates. Seats are charged at acceptance (`enrolUnderSeatCap`,
// apps/server/src/auth/invites.ts).
export interface SeatsUsageLike {
  seatQuantity: number | null;
  billableMemberCount: number | null;
}

/**
 * Seats needed if every pending invite plus `newInvites` is accepted:
 * `neededQuantity = max(seatQuantity, billableMemberCount + pendingInvitesCount + newInvites)` and
 * `shortfall = neededQuantity - seatQuantity`. `null` when there is no billing or the figures are unknown.
 */
export function computeInviteSeatShortfall(
  seats: SeatsUsageLike | null,
  pendingInvitesCount: number,
  newInvites = 1,
): { neededQuantity: number; shortfall: number } | null {
  if (seats?.seatQuantity == null || seats.billableMemberCount == null) return null;
  // At least one, even with an empty address box.
  const adding = Math.max(1, newInvites);
  const neededQuantity = Math.max(seats.seatQuantity, seats.billableMemberCount + pendingInvitesCount + adding);
  return { neededQuantity, shortfall: neededQuantity - seats.seatQuantity };
}

/**
 * Extra seats needed if every pending invite is accepted (no "+1" for a new invite). `null` when there
 * is no billing or already enough room.
 */
export function computePendingInviteSeatDemand(
  seats: SeatsUsageLike | null,
  pendingInvitesCount: number,
): { additionalSeats: number } | null {
  if (seats?.seatQuantity == null || seats.billableMemberCount == null || pendingInvitesCount <= 0) return null;
  const neededQuantity = Math.max(seats.seatQuantity, seats.billableMemberCount + pendingInvitesCount);
  const additionalSeats = neededQuantity - seats.seatQuantity;
  return additionalSeats > 0 ? { additionalSeats } : null;
}

/**
 * Whether an invitation could ever be accepted: `full` only when a fixed cap is filled by billable members
 * and no seats can be bought. Pending invites hold no seat.
 */
export function inviteAvailability(
  seats: SeatsUsageLike | null,
  maxSeats: number | null | undefined,
): { kind: "open" } | { kind: "full"; cap: number } {
  if (!seats || seats.billableMemberCount == null) return { kind: "open" };
  if (seats.seatQuantity != null) return { kind: "open" };
  if (maxSeats == null || !Number.isFinite(maxSeats)) return { kind: "open" };
  return seats.billableMemberCount >= maxSeats ? { kind: "full", cap: maxSeats } : { kind: "open" };
}
