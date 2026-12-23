import { useCallback, useEffect, useState } from "react";

// On wide screens the TOC button flips the stored rail preference (useTocPref). On phones there is no
// rail or overlay, so the button opens the contents as a sheet. The sheet state is temporary and does
// not change the stored preference.
export const TOC_SHEET_QUERY = "(max-width: 767px)"; // Tailwind `md`, the same cut as AppShell's drawer

export function useTocToggle(on: boolean, setOn: (v: boolean) => void, phone: boolean) {
  const [sheetOpen, setSheetOpen] = useState(false);
  // Leaving phone width (rotation, resize) closes an open sheet, since the page now has a rail.
  useEffect(() => { if (!phone) setSheetOpen(false); }, [phone]);
  const toggle = useCallback(() => {
    if (phone) setSheetOpen((v) => !v);
    else setOn(!on);
  }, [phone, on, setOn]);
  return { pressed: phone ? sheetOpen : on, toggle, sheetOpen: phone && sheetOpen, setSheetOpen };
}
