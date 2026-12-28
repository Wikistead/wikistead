// @vitest-environment happy-dom
// An `:::embed-external` nested in tabs, columns or details resolves on read and edit surfaces. The
// macro asks the host for an embed slot, and the host applies the allowlist at any depth, so a
// non-allowlisted URL degrades to a link inside containers too.
import { describe, it, expect } from "vitest";
import { renderMarkdownToDom, withEmbedHost, dispatchMacroRender, type EmbedHostSeam } from "../macros/md-render";
import { buildEmbedElement, embedMacro } from "../macros/embed";
import en from "../../i18n/locales/en.json";
import "../macros"; // register embed-external / tabs / details so the nested sink resolves them

const ALLOW = ["youtube.com"];
const seam: EmbedHostSeam = { build: (url) => buildEmbedElement(url, ALLOW) };
const ALLOWED = "https://www.youtube.com/embed/abc";
const BLOCKED = "https://evil.example/thing";

const renderNested = (doc: string) => {
  let dom: HTMLElement = document.createElement("div");
  withEmbedHost(seam, () => {
    dom.appendChild(renderMarkdownToDom(doc));
  });
  return dom;
};

describe("nested embed-external resolves through the host slot", () => {
  it("renders an allowlisted URL inside :::tabs as a sandboxed iframe", () => {
    const dom = renderNested(`::::tabs\n:::tab{title="A"}\n:::embed-external\n${ALLOWED}\n:::\n:::\n::::`);
    const frame = dom.querySelector("[data-testid=macro-embed-frame]") as HTMLIFrameElement;
    expect(frame, "the iframe rendered at depth").toBeTruthy();
    expect(frame.src).toBe(ALLOWED);
    expect(frame.getAttribute("sandbox"), "still sandboxed at depth").toContain("allow-scripts");
    // no placeholder remains
    const stalled = Array.from(dom.querySelectorAll("*")).filter(
      (el) => el.children.length === 0 && (el.textContent ?? "").includes(en.macro.name.embed),
    );
    expect(stalled, "no unresolved placeholder survives").toHaveLength(0);
  });

  it("resolves inside :::details", () => {
    const dom = renderNested(`::::details{summary="More"}\n:::embed-external\n${ALLOWED}\n:::\n::::`);
    expect(dom.querySelector("[data-testid=macro-embed-frame]")).toBeTruthy();
  });

  it("degrades a non-allowlisted host to a link when nested", () => {
    const dom = renderNested(`::::tabs\n:::tab{title="A"}\n:::embed-external\n${BLOCKED}\n:::\n:::\n::::`);
    expect(dom.querySelector("[data-testid=macro-embed-frame]"), "no iframe for an unlisted host").toBeNull();
    const degrade = dom.querySelector("[data-testid=macro-embed-degrade]") as HTMLAnchorElement;
    expect(degrade, "degrades to the link, not a broken frame").toBeTruthy();
    expect(degrade.tagName).toBe("A");
    expect(degrade.href).toContain("evil.example");
  });

  it("keeps the placeholder when no embed hook is installed", () => {
    const dom = document.createElement("div");
    dom.appendChild(renderMarkdownToDom(`::::tabs\n:::tab{title="A"}\n:::embed-external\n${ALLOWED}\n:::\n:::\n::::`));
    expect(dom.querySelector("[data-testid=macro-embed-frame]"), "nobody vouched for the URL → no frame").toBeNull();
    // The placeholder names the embed.
    const ph = dom.querySelector("[data-testid=macro-embed-external]")?.textContent ?? "";
    expect(ph.toLowerCase(), "the placeholder says which macro it is").toContain(en.macro.name.embed);
    expect(ph, "…and no longer says nothing at all").not.toBe("…");
  });

  it("uses the same slot at the top level", () => {
    const el = dispatchMacroRender(embedMacro as never, ALLOWED, {
      theme: {} as never,
      slotEnv: { embed: seam },
    })!;
    expect(el.querySelector("[data-testid=macro-embed-frame]"), "the dispatch answered the macro's ask").toBeTruthy();
    // without the hook, the same dispatch yields the placeholder
    const bare = dispatchMacroRender(embedMacro as never, ALLOWED, { theme: {} as never })!;
    expect(bare.textContent?.toLowerCase(), "the placeholder, naming itself").toContain(en.macro.name.embed);
  });
});

describe("nested embed-page", () => {
  it("resolves inside :::tabs", async () => {
    const { withTranscludeHost } = await import("../macros/md-render");
    const dom = document.createElement("div");
    withTranscludeHost({ resolve: async () => "resolved **body**", deniedLabel: "Cannot display this content" }, () => {
      dom.appendChild(renderMarkdownToDom(`::::tabs\n:::tab{title="A"}\n:::embed-page\npage-ref\n:::\n:::\n::::`));
    });
    await Promise.resolve(); await Promise.resolve();
    const holder = dom.querySelector("[data-testid=macro-embed-page-nested]") as HTMLElement;
    expect(holder, "the nested embed-page holder mounted").toBeTruthy();
    expect(holder.textContent).toContain("resolved");
  });
});
