// Decides what a macro is handed.
//
// - A fresh, frozen SDK per dispatch, so a retained reference can't widen later.
// - effective = declared ∩ caller: a nested macro never holds more than its parent.
// - The host passes the effective set through its re-entries (`withCallerCapabilities`).
//
// In the app's realm this is discipline. The security boundary for installed code is the extension
// frame (extensions/frame-host.ts).
import { ALLOWED_CAPABILITIES } from "./macro-registry";
import type { MacroTheme } from "./registry";

export type MacroCapability = "theme" | "render-markdown" | "host-list" | "host-embed" | "design-tokens";

// For macros that declare none (first-party). The full vocabulary, or undeclared containers would
// stop rendering their children. `host-embed` is deliberately absent from ALLOWED_CAPABILITIES, so
// third-party macros cannot get it yet.
export const DEFAULT_DECLARED: readonly MacroCapability[] = ["theme", "render-markdown", "host-list", "host-embed", "design-tokens"];

export function declaredCapabilities(macro: { capabilities?: readonly string[] }): ReadonlySet<string> {
  const raw = macro.capabilities;
  if (!raw) return new Set(DEFAULT_DECLARED);
  // Covers a macro that skipped registration.
  return new Set(raw.filter((c) => ALLOWED_CAPABILITIES.has(c)));
}

/** declared ∩ caller. A `null` caller is the document root. */
export function intersectCapabilities(
  declared: ReadonlySet<string>,
  caller: ReadonlySet<string> | null,
): ReadonlySet<string> {
  if (!caller) return new Set(declared);
  return new Set([...declared].filter((c) => caller.has(c)));
}

// What a macro receives. `theme` is present only if granted.
export interface MacroSdk {
  readonly capabilities: readonly MacroCapability[];
  readonly theme?: MacroTheme;
  /**
   * Render markdown from this macro's body. `relativeOffset` is inside that body, and the host adds its
   * base and clamps. A macro never supplies a document position, since positions feed the delete range
   * of nested macros. Needs `render-markdown`.
   */
  readonly renderMarkdown?: (src: string, relativeOffset?: number) => DocumentFragment;
  /** Opaque per-instance key for display state across re-renders (e.g. open tab). Not gated. */
  readonly instanceKey?: string;
  /**
   * Ask the host for a slot it owns and fills. Parameters are fixed-schema values with no markup. This
   * is the only way out for sandboxed macros, so it stays narrow. The macro only places the element
   * and never sees results. `null` when this surface has no host for the kind.
   */
  readonly hostSlot?: (params: HostSlotParams) => HTMLElement | null;
}

/** Values only. */
export type HostSlotParams =
  | {
      readonly kind: "list";
      readonly source: "tagged" | "children";
      readonly query?: string;
    }
  // External embed: allowlist-checked iframe or link.
  | {
      readonly kind: "embed";
      readonly url: string;
    };

export function createMacroSdk(args: {
  declared: ReadonlySet<string>;
  caller: ReadonlySet<string> | null;
  theme: MacroTheme;
  /** Doc offset of the body, or null if unanchored. */
  baseOffset?: number | null;
  /** The body. Relative offsets are clamped to it. */
  body?: string;
  /** Injected so this module stays free of the renderer. */
  render?: (src: string, absoluteOffset: number | undefined, caller: ReadonlySet<string>) => DocumentFragment;
  /** See MacroSdk.instanceKey. */
  instanceKey?: string;
  /** Slot factory bound to this surface. */
  hostSlot?: (params: HostSlotParams) => HTMLElement | null;
}): MacroSdk {
  const effective = intersectCapabilities(args.declared, args.caller);
  const renderMarkdown = effective.has("render-markdown") && args.render
    ? (src: string, relativeOffset?: number): DocumentFragment => {
        // Defence in depth. The macro can't express an absolute position anyway.
        const body = args.body ?? "";
        const rel = typeof relativeOffset === "number" && Number.isFinite(relativeOffset)
          ? Math.max(0, Math.min(Math.trunc(relativeOffset), body.length))
          : null;
        const base = args.baseOffset ?? null;
        const absolute = base != null && rel != null ? base + rel : undefined;
        // Nested macros intersect with this set.
        return args.render!(src, absolute, effective);
      }
    : undefined;
  const sdk: MacroSdk = {
    capabilities: Object.freeze([...effective].sort() as MacroCapability[]),
    ...(effective.has("theme") ? { theme: args.theme } : {}),
    ...(renderMarkdown ? { renderMarkdown } : {}),
    ...(args.instanceKey ? { instanceKey: args.instanceKey } : {}),
    // Gated per kind: `host-list` doesn't open `embed`, or the reverse.
    ...((effective.has("host-list") || effective.has("host-embed")) && args.hostSlot
      ? {
          hostSlot: (params: HostSlotParams): HTMLElement | null => {
            const need = params?.kind === "list" ? "host-list" : params?.kind === "embed" ? "host-embed" : null;
            if (!need || !effective.has(need)) throw new Error("hostSlot: capability not held");
            return args.hostSlot!(params);
          },
        }
      : {}),
  };
  // Frozen so a macro can't mutate what another render gets.
  return Object.freeze(sdk);
}

export const effectiveOf = (sdk: MacroSdk): ReadonlySet<string> => new Set(sdk.capabilities);

// Caller's effective set while the host re-enters its renderer. Saved and restored per dispatch
// (rendering is synchronous).
let callerCapabilities: ReadonlySet<string> | null = null;

export function withCallerCapabilities<T>(caller: ReadonlySet<string> | null, fn: () => T): T {
  const prev = callerCapabilities;
  callerCapabilities = caller;
  try { return fn(); } finally { callerCapabilities = prev; }
}

export const currentCallerCapabilities = (): ReadonlySet<string> | null => callerCapabilities;
