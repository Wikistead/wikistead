import type { MacroPresence } from "./live-preview/decorations";

// MacroPresence over Yjs awareness: a `macroEdit` field next to `user`, leaving yCollab's cursor sync
// alone.
export interface AwarenessLike {
  readonly clientID: number;
  setLocalStateField(field: string, value: unknown): void;
  getStates(): Map<number, Record<string, unknown>>;
  on(event: "change", cb: () => void): void;
  off(event: "change", cb: () => void): void;
}

// Clients (including self) editing the island at `anchor`, used to elect the seeder.
export function coOccupantClientIDs(awareness: AwarenessLike, anchor: string): number[] {
  const out: number[] = [];
  awareness.getStates().forEach((state, clientID) => {
    if (state?.["macroEdit"] === anchor) out.push(clientID);
  });
  return out;
}

// Two or more clients: only then is a shared doc created.
export function isIslandCoOccupied(awareness: AwarenessLike, anchor: string): boolean {
  return coOccupantClientIDs(awareness, anchor).length >= 2;
}

// Another client is editing this macro, so reveal shared source. An inline editor
// would overwrite them.
export function isPeerEditingIsland(awareness: AwarenessLike, anchor: string): boolean {
  return coOccupantClientIDs(awareness, anchor).some((id) => id !== awareness.clientID);
}

export function makeMacroPresence(awareness: AwarenessLike): MacroPresence {
  return {
    set(anchor: string | null) {
      try { awareness.setLocalStateField("macroEdit", anchor); } catch { /* awareness gone */ }
    },
    peers() {
      const out: { anchor: string; name: string; color: string }[] = [];
      awareness.getStates().forEach((state, clientId) => {
        if (clientId === awareness.clientID) return; // self
        const anchor = state?.["macroEdit"];
        const u = state?.["user"] as { name?: string; color?: string } | undefined;
        if (typeof anchor === "string" && u) out.push({ anchor, name: String(u.name ?? ""), color: String(u.color ?? "#888") });
      });
      return out;
    },
    subscribe(cb: () => void) {
      awareness.on("change", cb);
      return () => awareness.off("change", cb);
    },
  };
}
