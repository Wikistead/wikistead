import { createContext } from "react";

// A slot at the start of AppShell's header where a screen can portal its own leading controls (e.g. the
// settings nav toggle and title on a phone), avoiding a second bar. Null outside AppShell, where callers
// keep their own bar.
export const HeaderLeadSlotContext = createContext<HTMLElement | null>(null);
