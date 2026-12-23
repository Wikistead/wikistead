import type { ReactNode } from "react";

/**
 * A fixed box for a row's leading visual, so person rows (24px avatar) and group rows (16px icon) start
 * their names at the same x. The icon stays small and is centred, since a lucide glyph at 24px looks
 * heavier than the chip. `ROW_LEAD_PX` is shared with the avatar size.
 */
export const ROW_LEAD_PX = 24;

export function RowLead({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden
      className="inline-flex flex-none items-center justify-center"
      style={{ width: ROW_LEAD_PX, height: ROW_LEAD_PX }}
    >
      {children}
    </span>
  );
}
