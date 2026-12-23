import type React from "react";
import { LIST_SCROLL_MAX, ScrollBox } from "./ScrollBox";

// Shared rows for administrative lists, separated by rules and not boxed. The rule is on each row
// (`divide-y` breaks when callers wrap rows). The last row's rule is transparent so it keeps
// the same height as the other rows.

/** A row in an administrative list, separated by a rule. */
export function ListRow({ children, className = "", ...rest }: React.ComponentProps<"div">) {
  return (
    <div
      className={`flex items-center gap-2.5 border-b border-border px-1 py-2 last:border-transparent ${className}`}
      {...rest}
    >
      {children}
    </div>
  );
}

/** The box a list of `ListRow`s lives in. Uses `max-h` so short lists do not get
 *  an empty frame. The cap and fill-to-bottom behaviour come from `ScrollBox`. */
export { LIST_SCROLL_MAX };

// `overflow-x-auto` gives fixed-column `<table>` rows (SpaceTrashTab, AdminSpacesTab) a horizontal
// scroll at phone width. Plain flex rows never overflow.
export function ListBox({ className = "", ...rest }: React.ComponentProps<typeof ScrollBox>) {
  return <ScrollBox className={`overflow-x-auto ${className}`} {...rest} />;
}
