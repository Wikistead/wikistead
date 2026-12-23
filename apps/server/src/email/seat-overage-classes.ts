// Seat-related mail classes. Kept in their own module because builders import `registerEmailBuilder`
// from `outbox.ts`. If `outbox.ts` imported a const from a builder, the import cycle could read it
// before initialization.
export const SEAT_OVERAGE_FROZEN_MEMBER_CLASS = 'seat_overage_frozen_member'
export const SEAT_OVERAGE_FROZEN_ADMIN_CLASS = 'seat_overage_frozen_admin'
// Sent to every admin on any successful change through POST /billing/seats, unlike the freeze notice.
export const SEAT_QUANTITY_CHANGED_ADMIN_CLASS = 'seat_quantity_changed_admin'
// An accepted invite needed a seat and the charge failed (e.g. card declined). No admin is present
// at that moment, so this mail is how they find out. Not silenceable.
export const INVITE_SEAT_CHARGE_FAILED_ADMIN_CLASS = 'invite_seat_charge_failed_admin'
// A join through the invite link was refused because no paid seat was free (the link never buys
// one). Limited to one mail per link per day by the link row (auth/invite-links.ts).
export const INVITE_LINK_SEAT_FULL_ADMIN_CLASS = 'invite_link_seat_full_admin'
