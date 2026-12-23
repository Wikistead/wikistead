// The bordered inset box settings screens draw around a group of controls or output (a one-time
// secret, a DNS record). A class, because divs, labels and spans all use it.
// Full-page cards (sign-in, password reset) use a larger style.
const PANEL_SHAPE = "rounded-md border p-3";

export const PANEL = `${PANEL_SHAPE} border-border`;

/** The same box with an accent border, for content to act on now. A separate constant so two
 *  border colors never meet in one class list. */
export const PANEL_ACCENT = `${PANEL_SHAPE} border-[color-mix(in_srgb,var(--accent)_40%,var(--border))]`;
