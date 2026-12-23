// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { isAllowlistedEmbed, buildEmbedElement, unembeddableGuidance } from "./embed";

// External embeds become sandboxed iframes only for allowlisted hosts. Everything else degrades
// to a link.
describe("isAllowlistedEmbed", () => {
  const allow = ["youtube.com", "player.vimeo.com"];

  it("allows an exact allowlisted host over https", () => {
    expect(isAllowlistedEmbed("https://youtube.com/embed/x", allow)).toBe(true);
    expect(isAllowlistedEmbed("https://player.vimeo.com/video/1", allow)).toBe(true);
  });

  it("allows a subdomain of an allowlisted host", () => {
    expect(isAllowlistedEmbed("https://www.youtube.com/embed/x", allow)).toBe(true);
  });

  it("rejects a look-alike host that merely ends with the allowlisted string", () => {
    expect(isAllowlistedEmbed("https://evilyoutube.com/x", allow)).toBe(false);
    expect(isAllowlistedEmbed("https://youtube.com.evil.test/x", allow)).toBe(false);
  });

  it("rejects a non-allowlisted host", () => {
    expect(isAllowlistedEmbed("https://example.com/x", allow)).toBe(false);
  });

  it("rejects non-https schemes even for an allowlisted host", () => {
    expect(isAllowlistedEmbed("http://youtube.com/x", allow)).toBe(false);
    expect(isAllowlistedEmbed("javascript:alert(1)", allow)).toBe(false);
    expect(isAllowlistedEmbed("data:text/html,<script>", allow)).toBe(false);
  });

  it("rejects everything when the allowlist is empty (opt-in off by default)", () => {
    expect(isAllowlistedEmbed("https://youtube.com/x", [])).toBe(false);
  });

  it("does not throw on an unparseable URL", () => {
    expect(isAllowlistedEmbed("not a url", allow)).toBe(false);
  });

  // A same-origin iframe with allow-scripts + allow-same-origin escapes the sandbox, so the app's
  // own origin is never framed even if an admin allowlists it.
  it("rejects the app's own origin even when it is in the allowlist", () => {
    const w = window as unknown as { happyDOM?: { setURL(u: string): void } };
    w.happyDOM?.setURL("https://app.example.test/p/x");
    try {
      expect(isAllowlistedEmbed("https://app.example.test/embed/y", ["app.example.test"])).toBe(false);
    } finally {
      w.happyDOM?.setURL("http://localhost/");
    }
  });

  it("strips a userinfo bypass to the real host (youtube.com@evil.com → not allowlisted)", () => {
    expect(isAllowlistedEmbed("https://youtube.com@evil.com/x", ["youtube.com"])).toBe(false);
  });
});

describe("buildEmbedElement", () => {
  const allow = ["youtube.com"];

  it("renders a sandboxed, no-referrer iframe for an allowlisted host", () => {
    const el = buildEmbedElement("https://www.youtube.com/embed/x", allow);
    expect(el.tagName).toBe("IFRAME");
    const sandbox = el.getAttribute("sandbox") ?? "";
    expect(sandbox).toContain("allow-scripts");
    // No top navigation, modals or downloads.
    expect(sandbox).not.toContain("allow-top-navigation");
    expect(sandbox).not.toContain("allow-modals");
    // no-referrer would trigger YouTube error 153. Only the origin is sent cross-origin.
    expect(el.getAttribute("referrerpolicy")).toBe("strict-origin-when-cross-origin");
    expect(el.getAttribute("referrerpolicy")).not.toBe("no-referrer");
    expect(el.getAttribute("src")).toBe("https://www.youtube.com/embed/x");
  });

  it("degrades a non-allowlisted URL to an external link", () => {
    const el = buildEmbedElement("https://example.com/x", allow);
    expect(el.tagName).toBe("A");
    expect(el.getAttribute("href")).toBe("https://example.com/x");
    expect(el.getAttribute("rel")).toContain("noreferrer");
    expect(el.getAttribute("rel")).toContain("nofollow");
  });

  // The degrade element is a live <a>, so a dangerous scheme must render as plain text instead.
  it("degrades a javascript: URL to plain text with no href", () => {
    const el = buildEmbedElement("javascript:alert(document.cookie)", allow);
    expect(el.tagName).toBe("SPAN");
    expect(el.getAttribute("href")).toBeNull();
    expect(el.textContent).toBe("javascript:alert(document.cookie)");
  });

  it("degrades data:, vbscript: and file: URLs to plain text", () => {
    for (const bad of ["data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)", "file:///etc/passwd", "java\tscript:alert(1)"]) {
      const el = buildEmbedElement(bad, allow);
      expect(el.tagName, `${bad} must not be a link`).toBe("SPAN");
      expect(el.getAttribute("href")).toBeNull();
    }
  });

  it("degrades the app's own origin to a link even if allowlisted", () => {
    const w = window as unknown as { happyDOM?: { setURL(u: string): void } };
    w.happyDOM?.setURL("https://app.example.test/p/x");
    try {
      const el = buildEmbedElement("https://app.example.test/embed/y", ["app.example.test"]);
      expect(el.tagName).toBe("A");
    } finally {
      w.happyDOM?.setURL("http://localhost/");
    }
  });
});

// Hosts that refuse framing (X-Frame-Options/CSP) would show a blank iframe, so known URL shapes
// get a guidance message instead. Only consulted for allowlisted hosts.
describe("unembeddableGuidance", () => {
  it("flags Google's Maps share-link shortener regardless of path", () => {
    expect(unembeddableGuidance("https://maps.app.goo.gl/abc123")).toBe("macro.embedUnembeddableGoogleMaps");
  });

  it("flags the bare goo.gl/maps/… shortener form", () => {
    expect(unembeddableGuidance("https://goo.gl/maps/xyz")).toBe("macro.embedUnembeddableGoogleMaps");
    expect(unembeddableGuidance("https://www.goo.gl/maps/xyz")).toBe("macro.embedUnembeddableGoogleMaps");
  });

  it("flags an ordinary google.com/maps/… page (not the embed path)", () => {
    expect(unembeddableGuidance("https://www.google.com/maps/place/Tokyo")).toBe("macro.embedUnembeddableGoogleMaps");
    expect(unembeddableGuidance("https://google.com/maps/@35,139,12z")).toBe("macro.embedUnembeddableGoogleMaps");
  });

  it("flags /maps with no trailing slash, maps.google.com, and other Google ccTLDs", () => {
    expect(unembeddableGuidance("https://www.google.com/maps?q=Tokyo")).toBe("macro.embedUnembeddableGoogleMaps");
    expect(unembeddableGuidance("https://maps.google.com/maps/place/Tokyo")).toBe("macro.embedUnembeddableGoogleMaps");
    expect(unembeddableGuidance("https://www.google.co.jp/maps/place/Tokyo")).toBe("macro.embedUnembeddableGoogleMaps");
    expect(unembeddableGuidance("https://www.google.co.uk/maps/place/London")).toBe("macro.embedUnembeddableGoogleMaps");
  });

  it("does not flag the embeddable Maps URL (Share → Embed a map)", () => {
    expect(unembeddableGuidance("https://www.google.com/maps/embed?pb=!1m18")).toBeNull();
    expect(unembeddableGuidance("https://maps.google.com/maps/embed?pb=!1m18")).toBeNull();
  });

  it("does not flag an unrelated google.com page or a look-alike host", () => {
    expect(unembeddableGuidance("https://www.google.com/search?q=x")).toBeNull();
    expect(unembeddableGuidance("https://evilgoogle.com/maps/x")).toBeNull();
    expect(unembeddableGuidance("https://maps.app.goo.gl.evil.test/x")).toBeNull();
    expect(unembeddableGuidance("https://notgoo.gl/maps/x")).toBeNull();
  });

  it("does not flag an unrelated host", () => {
    expect(unembeddableGuidance("https://youtube.com/embed/x")).toBeNull();
  });

  it("does not throw on an unparseable URL", () => {
    expect(unembeddableGuidance("not a url")).toBeNull();
  });
});

describe("guides the reader on known-unembeddable URLs in buildEmbedElement", () => {
  it("renders guidance and a real link instead of an iframe for an allowlisted host", () => {
    const el = buildEmbedElement("https://maps.app.goo.gl/abc123", ["maps.app.goo.gl", "google.com"]);
    expect(el.tagName).not.toBe("IFRAME");
    expect(el.getAttribute("data-testid")).toBe("macro-embed-unembeddable");
    expect(el.textContent).toContain("This page can't be shown in a frame here.");
    const link = el.querySelector('[data-testid="macro-embed-unembeddable-link"]');
    expect(link?.getAttribute("href")).toBe("https://maps.app.goo.gl/abc123");
  });

  it("still embeds the real Google Maps embed URL when google.com is allowlisted", () => {
    const el = buildEmbedElement("https://www.google.com/maps/embed?pb=!1m18", ["google.com"]);
    expect(el.tagName).toBe("IFRAME");
    expect(el.getAttribute("src")).toBe("https://www.google.com/maps/embed?pb=!1m18");
  });

  // Export and print call buildEmbedElement(url, []) so every embed becomes a real link. Guidance
  // there would drop the URL.
  it("degrades a non-embeddable Maps URL to a link when the host is not allowlisted", () => {
    const el = buildEmbedElement("https://maps.app.goo.gl/abc123", []);
    expect(el.tagName).toBe("A");
    expect(el.getAttribute("data-testid")).toBe("macro-embed-degrade");
    expect(el.getAttribute("href")).toBe("https://maps.app.goo.gl/abc123");
  });

  it("never produces guidance with an empty allowlist", () => {
    for (const url of ["https://maps.app.goo.gl/x", "https://www.google.com/maps/place/Tokyo", "https://goo.gl/maps/x"]) {
      const el = buildEmbedElement(url, []);
      expect(el.getAttribute("data-testid"), url).toBe("macro-embed-degrade");
      expect(el.getAttribute("href"), url).toBe(url);
    }
  });
});

// With a frameability probe, buildEmbedElement returns a loading placeholder and swaps it once the
// probe resolves. Showing an iframe early risks removing it later.
describe("checks frameability asynchronously in buildEmbedElement (opts.checkFrameability)", () => {
  const allow = ["youtube.com"];

  it("returns a loading placeholder until the probe resolves", () => {
    const el = buildEmbedElement("https://youtube.com/embed/x", allow, { checkFrameability: () => new Promise(() => {}) });
    expect(el.tagName).not.toBe("IFRAME");
    expect(el.getAttribute("data-testid")).toBe("macro-embed-loading");
  });

  it("swaps to the iframe when the probe resolves embeddable", async () => {
    const el = buildEmbedElement("https://youtube.com/embed/x", allow, { checkFrameability: async () => "embeddable" });
    await Promise.resolve().then(() => Promise.resolve()); // flush the .then() callback
    expect(el.querySelector("iframe")).not.toBeNull();
    expect(el.getAttribute("data-testid")).toBe("macro-embed-external");
  });

  it("swaps to guidance when the probe resolves refused", async () => {
    const el = buildEmbedElement("https://youtube.com/embed/x", allow, { checkFrameability: async () => "refused" });
    await Promise.resolve().then(() => Promise.resolve());
    expect(el.querySelector("iframe")).toBeNull();
    expect(el.querySelector('[data-testid="macro-embed-unembeddable-link"]')?.getAttribute("href")).toBe("https://youtube.com/embed/x");
  });

  it("falls back to the iframe when the probe rejects", async () => {
    const el = buildEmbedElement("https://youtube.com/embed/x", allow, { checkFrameability: async () => { throw new Error("network"); } });
    await Promise.resolve().then(() => Promise.resolve());
    expect(el.querySelector("iframe"), "a failed probe still shows the iframe").not.toBeNull();
  });

  it("calls the block-widget onMeasure hook after the async swap (height changed)", async () => {
    let measured = 0;
    buildEmbedElement("https://youtube.com/embed/x", allow, { checkFrameability: async () => "embeddable", onMeasure: () => { measured++; } });
    await Promise.resolve().then(() => Promise.resolve());
    expect(measured, "onMeasure fires after the swap").toBe(1);
  });

  it("does not probe a non-allowlisted host", () => {
    let called = false;
    const el = buildEmbedElement("https://example.com/x", allow, { checkFrameability: async () => { called = true; return "embeddable"; } });
    expect(el.getAttribute("data-testid")).toBe("macro-embed-degrade");
    expect(called, "a URL that degrades to a link is not probed").toBe(false);
  });
});
