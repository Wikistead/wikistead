import type { DirectiveMacro } from "./registry";
import { embedHtmlRender } from "@wikistead/macro-render";
import { macroPlaceholder, showPlaceholder, showMacroLoading } from "./placeholder";
import { coverFrame } from "../../ui/loading-block";
import { safeHref } from "./md-render";
import i18n from "../../i18n";

// :::embed-external: the body is a URL. The host renders allowlisted ones as a sandboxed iframe (no
// server proxy, so no SSRF), others as a link. Server export is always a link.
export const embedMacro: DirectiveMacro = {
  kind: "directive",
  // The palette label is an action.
  nameKey: "macro.name.embed",
  name: "embed-external",
  exportFidelity: "degrade", // an iframe can't be static HTML
  revealOnCursor: true,
  // URL is edited in a modal, so the caret selects the atom.
  atomSelectable: true,
  liveRender: (body, ctx) => {
    // The host slot applies the allowlist, nested copies too.
    const url = body.trim();
    if (url) {
      const slot = ctx?.hostSlot?.({ kind: "embed", url });
      if (slot) return slot;
    }
    // No host here, or empty body.
    const el = document.createElement("div");
    el.className = "cm-lp-macro cm-lp-embed-external";
    el.setAttribute("data-testid", "macro-embed-external");
    // The URL stays in the source. Export renders a real link.
    showPlaceholder(el, embedMacro, url ? "no-host" : "empty-url");
    return el;
  },
  htmlRender: embedHtmlRender, // a link in static HTML
  slash: { labelKey: "palette.embed", keywords: "embed external iframe youtube video url 埋め込み 外部 リンク", insert: ":::embed-external\n\n:::", caret: 18 },
};

// https and allowlisted, exactly or as a subdomain ("youtube.com" matches "www.youtube.com", not
// "evilyoutube.com").
export function isAllowlistedEmbed(url: string, allowlist: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  // Never iframe our own origin: allow-scripts + allow-same-origin there escapes the sandbox.
  // URL parsing strips userinfo, so "youtube.com@evil.com" is evil.com.
  if (typeof window !== "undefined" && window.location && u.origin === window.location.origin) return false;
  const host = u.hostname.toLowerCase();
  return allowlist.some((raw) => {
    const h = raw.trim().toLowerCase().replace(/^\.+/, "");
    return h !== "" && (host === h || host.endsWith("." + h));
  });
}

// Hosts that refuse framing except on one path. Allowlisting them would give blank iframes elsewhere.
interface UnembeddableRule {
  test: (u: URL) => boolean;
  key: string; // i18n key, apps/web/src/i18n/locales/{en,ja}.json
}
// google.<ccTLD> or maps.google.*, with or without `www.`.
const GOOGLE_HOST = /^(?:www\.|maps\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/i;
const UNEMBEDDABLE_RULES: readonly UnembeddableRule[] = [
  {
    // Google Maps sends X-Frame-Options: SAMEORIGIN except on /maps/embed. This includes share shorteners.
    test: (u) =>
      u.hostname === "maps.app.goo.gl" ||
      (/^(?:www\.)?goo\.gl$/i.test(u.hostname) && u.pathname.startsWith("/maps")) ||
      (GOOGLE_HOST.test(u.hostname) && /^\/maps(?:\/|$)/.test(u.pathname) && !u.pathname.startsWith("/maps/embed")),
    key: "macro.embedUnembeddableGoogleMaps",
  },
];

/** i18n key for a known-unembeddable URL, or null. */
export function unembeddableGuidance(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const rule = UNEMBEDDABLE_RULES.find((r) => r.test(u));
  return rule ? rule.key : null;
}

// Per-URL probe from the host. Without it the client-side table is used.
export interface EmbedFrameabilityOpts {
  readonly checkFrameability?: (url: string) => Promise<"embeddable" | "refused">;
  /** CodeMirror's measure hook, needed because the swap changes height. */
  readonly onMeasure?: () => void;
}

function buildIframe(trimmed: string): HTMLIFrameElement {
  const iframe = document.createElement("iframe");
  iframe.className = "cm-lp-embed-frame";
  iframe.src = trimmed;
  iframe.setAttribute("data-testid", "macro-embed-frame");
  // Minimal sandbox. allow-same-origin only for cross-origin frames: on our own origin it would
  // disable the sandbox.
  let sameOrigin = false;
  try { sameOrigin = typeof window !== "undefined" && !!window.location && new URL(trimmed).origin === window.location.origin; } catch { /* unparseable: treat as cross-origin, still sandboxed */ }
  iframe.setAttribute("sandbox", sameOrigin ? "allow-scripts allow-popups allow-presentation" : "allow-scripts allow-same-origin allow-popups allow-presentation");
  // Not `no-referrer`: YouTube needs a Referer (error 153). This sends only the origin cross-origin.
  iframe.setAttribute("referrerpolicy", "strict-origin-when-cross-origin");
  iframe.setAttribute("loading", "lazy");
  iframe.setAttribute("allow", "fullscreen"); // YouTube/Vimeo expect this
  iframe.setAttribute("allowfullscreen", "");
  coverFrame(iframe, macroPlaceholder(embedMacro, "loading"));
  return iframe;
}

// Refusal text plus a link, so the content stays reachable.
function buildUnembeddableGuidance(trimmed: string): HTMLElement {
  const div = document.createElement("div");
  div.className = "cm-lp-macro cm-lp-embed-unembeddable";
  div.setAttribute("data-testid", "macro-embed-unembeddable");
  const p = document.createElement("p");
  p.textContent = i18n.t("macro.embedUnembeddable");
  div.appendChild(p);
  const href = safeHref(trimmed);
  if (href) {
    const a = document.createElement("a");
    a.setAttribute("data-testid", "macro-embed-unembeddable-link");
    a.href = href;
    a.textContent = trimmed;
    a.target = "_blank";
    a.rel = "noopener noreferrer nofollow";
    div.appendChild(a);
  }
  return div;
}

// Iframe for an allowlisted host, else a link.
export function buildEmbedElement(url: string, allowlist: readonly string[], opts?: EmbedFrameabilityOpts): HTMLElement {
  const trimmed = url.trim();
  if (isAllowlistedEmbed(trimmed, allowlist)) {
    if (opts?.checkFrameability) {
      // Probe before showing, so "refused to connect" never flashes. Only a definite refusal shows
      // guidance. Failures fail open to the iframe.
      const holder = document.createElement("div");
      holder.className = "cm-lp-macro cm-lp-embed-external";
      holder.setAttribute("data-testid", "macro-embed-loading");
      showMacroLoading(holder, embedMacro);
      void opts.checkFrameability(trimmed).then(
        (verdict) => {
          holder.removeAttribute("data-wks-placeholder");
          holder.replaceChildren(verdict === "refused" ? buildUnembeddableGuidance(trimmed) : buildIframe(trimmed));
          holder.setAttribute("data-testid", "macro-embed-external");
          opts.onMeasure?.();
        },
        () => {
          // Fail open if a checker rejects.
          holder.removeAttribute("data-wks-placeholder");
          holder.replaceChildren(buildIframe(trimmed));
          holder.setAttribute("data-testid", "macro-embed-external");
          opts.onMeasure?.();
        },
      );
      return holder;
    }
    // No probe: use the table.
    const guidanceKey = unembeddableGuidance(trimmed);
    if (guidanceKey) return buildUnembeddableGuidance(trimmed);
    return buildIframe(trimmed);
  }
  // Link only for a safe scheme: the body is user text, so `javascript:` or `data:` would be stored
  // XSS on public pages. Others render as text.
  const href = safeHref(trimmed);
  if (!href) {
    const span = document.createElement("span");
    span.className = "cm-lp-embed-degrade";
    span.setAttribute("data-testid", "macro-embed-degrade");
    span.textContent = trimmed || "(empty embed)";
    return span;
  }
  const a = document.createElement("a");
  a.className = "cm-lp-embed-degrade";
  a.setAttribute("data-testid", "macro-embed-degrade");
  a.href = href;
  a.textContent = trimmed || "(empty embed)"; // original text, since only the href is sanitized
  a.target = "_blank";
  a.rel = "noopener noreferrer nofollow";
  return a;
}
