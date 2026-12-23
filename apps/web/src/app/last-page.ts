// The member's last visited page, so "/" reopens it (best-effort, per tenant and member). "/" re-checks
// view access first, so a trashed or revoked page falls back to the first space.

const PREFIX = "wks:last-page:";

function keyFor(tenantId: string, sub: string | null): string | null {
  if (!tenantId || !sub) return null;
  return `${PREFIX}${tenantId}:${sub}`;
}

export function readLastPage(tenantId: string, sub: string | null): string | null {
  const key = keyFor(tenantId, sub);
  if (!key) return null;
  try {
    const v = localStorage.getItem(key);
    return v && /^[A-Za-z0-9_-]{1,128}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function recordLastPage(tenantId: string, sub: string | null, pageId: string): void {
  const key = keyFor(tenantId, sub);
  if (!key || !pageId) return;
  try {
    localStorage.setItem(key, pageId);
  } catch {
    /* storage unavailable: the landing falls back to the first space */
  }
}

// Removes the entry, optionally only if it still points at `pageId` (e.g. a page just trashed).
export function forgetLastPage(tenantId: string, sub: string | null, pageId?: string): void {
  const key = keyFor(tenantId, sub);
  if (!key) return;
  try {
    if (pageId && localStorage.getItem(key) !== pageId) return;
    localStorage.removeItem(key);
  } catch {
    /* storage unavailable */
  }
}

// On sign-out, removes every entry on this device (like clearAllRecentPages for search recents).
export function clearAllLastPages(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(PREFIX)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* storage unavailable: nothing was stored either */
  }
}
