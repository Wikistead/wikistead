import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { User } from "lucide-react";
import { LANGS } from "@wikistead/i18n-shared";
import { Avatar } from "../ui/Avatar";
import { initials } from "../ui/avatar";
import type { AwarenessLike } from "../editor/macro-presence";

// The page header's "who else is here" faces. Only reads the editor's awareness, never writes it.
// The current user is excluded.

export const FACEPILE_MAX = 5;

export interface Peer {
  key: string;
  name: string;
  color: string;
  picture: string | null;
  guest: boolean;
}

// A guest's name is "Guest" in that guest's own language, so every locale's word is recognised.
export function guestNames(getResource: (lang: string, ns: string, key: string) => unknown): Set<string> {
  const out = new Set<string>();
  for (const lang of LANGS) {
    const v = getResource(lang, "translation", "collab.guest");
    if (typeof v === "string" && v) out.add(v);
  }
  return out;
}

/** Pure: the remote peers to draw, deduplicated (one member in two tabs is one face). Exported for tests. */
export function peersFromStates(states: Map<number, Record<string, unknown>>, selfId: number, guests: ReadonlySet<string>): Peer[] {
  const out: Peer[] = [];
  const seen = new Set<string>();
  states.forEach((state, clientID) => {
    if (clientID === selfId) return;
    const u = state?.["user"] as { name?: unknown; color?: unknown; picture?: unknown } | undefined;
    if (!u || typeof u.name !== "string" || !u.name) return;
    const name = u.name;
    const color = typeof u.color === "string" ? u.color : "";
    const picture = typeof u.picture === "string" && u.picture ? u.picture : null;
    const guest = !picture && guests.has(name);
    // Each guest connection is its own face, while members are merged per identity.
    const key = guest ? `guest:${clientID}` : `member:${name}:${color}:${picture ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ key, name, color, picture, guest });
  });
  // Members first, then guests, sorted by name.
  return out.sort((a, b) => Number(a.guest) - Number(b.guest) || a.name.localeCompare(b.name));
}

function usePeers(awareness: AwarenessLike | null, guests: ReadonlySet<string>): Peer[] {
  const [peers, setPeers] = useState<Peer[]>([]);
  useEffect(() => {
    if (!awareness) { setPeers([]); return; }
    const read = () => setPeers(peersFromStates(awareness.getStates(), awareness.clientID, guests));
    read();
    awareness.on("change", read);
    return () => awareness.off("change", read);
  }, [awareness, guests]);
  return peers;
}

function Face({ p }: { p: Peer }) {
  // Guests get a neutral chip and glyph. A colour would suggest a specific person.
  if (p.guest) {
    return (
      <span role="img" aria-label={p.name} data-tip={p.name}
        className="inline-flex size-6 items-center justify-center rounded-full bg-[var(--fg-dim)] text-[var(--bg)]">
        <User size={14} aria-hidden="true" />
      </span>
    );
  }
  if (p.picture) return <Avatar name={p.name} src={p.picture} size={24} />;
  // Same colour as this peer's cursor, from the awareness state.
  return (
    <span role="img" aria-label={p.name} data-tip={p.name} style={{ background: p.color || "var(--fg-dim)" }}
      className="inline-flex size-6 select-none items-center justify-center whitespace-nowrap rounded-full text-[0.62rem] font-semibold uppercase leading-none text-white">
      {initials(p.name)}
    </span>
  );
}

export function PresenceFacepile({ awareness, max = FACEPILE_MAX }: { awareness: AwarenessLike | null; max?: number }) {
  const { t, i18n } = useTranslation();
  const guests = useMemo(() => guestNames((l, ns, k) => i18n.getResource(l, ns, k)), [i18n]);
  const peers = usePeers(awareness, guests);
  if (peers.length === 0) return null;
  const shown = peers.slice(0, max);
  const rest = peers.length - shown.length;
  return (
    <ul className="flex items-center -space-x-1.5" aria-label={t("page.presence")} data-testid="presence-facepile" data-count={peers.length}>
      {shown.map((p) => (
        <li key={p.key} className="flex rounded-full ring-2 ring-[var(--bg)]" data-testid="presence-face" data-guest={p.guest || undefined}>
          <Face p={p} />
        </li>
      ))}
      {rest > 0 && (
        <li className="flex rounded-full ring-2 ring-[var(--bg)]" data-testid="presence-more">
          <span role="img" aria-label={t("page.presenceMore", { count: rest })} data-tip={peers.slice(max).map((p) => p.name).join(", ")}
            className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-panel-2 px-1 text-[0.7rem] font-semibold text-foreground">
            +{rest}
          </span>
        </li>
      )}
    </ul>
  );
}
