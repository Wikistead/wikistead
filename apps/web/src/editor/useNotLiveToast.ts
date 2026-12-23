// Not-live state as a persistent toast, one per editor. A manual dismiss sticks until the reason
// changes. Before the first live connection, GRACE_MS hides the handshake (not restarted on reason
// flips, so a reconnect loop can't hide an outage). `live` is separate because `toastReason` is also
// null before the first connection.
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { notify } from "../ui/toast";
import type { NotLiveReason } from "./liveness";

const KEY: Record<NotLiveReason, string> = {
  connecting: "collab.notSaving.connecting",
  unauthenticated: "collab.notSaving.unauthenticated",
  "read-only": "collab.notSaving.readOnly",
  syncing: "collab.notSaving.syncing",
  "at-capacity": "collab.notSaving.atCapacity",
};

// The audience is in the id. Guest wording omits admins and share links.
const AT_CAPACITY_GUEST_KEY = "collab.notSaving.atCapacityGuest";

// These show with nothing typed, so they have their own titles.
const TITLE: Partial<Record<NotLiveReason, string>> = {
  "read-only": "collab.notSaving.readOnlyTitle",
  "at-capacity": "collab.notSaving.atCapacityTitle",
};

/** Grace before the first connection. A slow handshake can take ~700ms. */
export const GRACE_MS = 2000;

/** The reason to show, or null. Shared by both editing surfaces. */
export function toastReason(s: { canEdit: boolean; reason: NotLiveReason | null; unsynced: boolean }): NotLiveReason | null {
  // View-only surfaces never join, so stay "connecting".
  if (!s.canEdit) return null;
  // Even without unsent changes.
  if (s.reason === "read-only" || s.reason === "at-capacity") return s.reason;
  // Waiting states only with unsent changes.
  return s.unsynced ? s.reason : null;
}

export function useNotLiveToast(id: string, reason: NotLiveReason | null, live = false) {
  const { t } = useTranslation();
  const hasBeenLive = useRef(false);
  const graceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestReason = useRef<NotLiveReason | null>(null);

  useEffect(() => {
    const isGuest = id.startsWith("notlive:guest:");
    const show = (r: NotLiveReason) => {
      const bodyKey = r === "at-capacity" && isGuest ? AT_CAPACITY_GUEST_KEY : KEY[r];
      notify.persistent(id, t(TITLE[r] ?? "collab.notSaving.title"), t(bodyKey));
    };
    latestReason.current = reason;
    if (live) hasBeenLive.current = true;

    if (reason === null) {
      if (graceTimer.current !== null) {
        clearTimeout(graceTimer.current);
        graceTimer.current = null;
      }
      notify.dismiss(id);
      return;
    }

    // These don't resolve on their own: no grace.
    if (hasBeenLive.current || reason === "read-only" || reason === "at-capacity") {
      // Disconnect after being live: show now.
      show(reason);
      return;
    }

    // Don't restart a running timer.
    if (graceTimer.current === null) {
      graceTimer.current = setTimeout(() => {
        graceTimer.current = null;
        const r = latestReason.current;
        if (r) show(r);
      }, GRACE_MS);
    }
  }, [id, reason, live, t]);

  useEffect(() => () => {
    if (graceTimer.current !== null) clearTimeout(graceTimer.current);
    notify.dismiss(id);
  }, [id]);
}
