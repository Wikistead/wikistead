// @vitest-environment happy-dom
// Every registered macro, rendered with an empty body, must show either visible structure or a
// localized placeholder that names the macro.
import { describe, it, expect } from "vitest";
import { registeredMacros } from "./index";
import { renderMarkdownToDom, dispatchMacroRender } from "./md-render";
import { macroPlaceholder, macroDisplayName, deniedEmbedLabel, type MacroPlaceholderState } from "./placeholder";
import en from "../../i18n/locales/en.json";
import ja from "../../i18n/locales/ja.json";
const ctx = { theme: "light" } as never;

describe("every macro names itself when it cannot show its content", () => {
  it("finds the registered macros", () => {
    expect(registeredMacros().length).toBeGreaterThan(10);
  });

  it("renders every empty macro as something that names it or draws a box", () => {
    // Goes through the full renderer, since some macros return null from dispatch when empty.
    const offenders: string[] = [];
    for (const macro of registeredMacros()) {
      const id = macro.kind === "fence" ? macro.lang : macro.name;
      const src = macro.kind === "fence" ? "```" + id + "\n```\n" : `:::${id}\n:::\n`;
      const host = document.createElement("div");
      host.appendChild(renderMarkdownToDom(src));
      const text = (host.textContent ?? "").trim();
      if (host.querySelectorAll("*").length === 0) { offenders.push(`${id}: renders nothing at all`); continue; }
      if (text === "…") { offenders.push(`${id}: renders only "…"`); continue; }
      // Container macros (callout, columns) may render as an empty box.
      const named = text.includes(macroDisplayName(macro));
      const boxed = host.querySelector("[class*=cm-lp-], table, details, section, ul, ol") !== null;
      if (!named && !boxed) offenders.push(`${id}: neither names itself nor draws a box (text: ${JSON.stringify(text)})`);
    }
    expect(offenders).toEqual([]);
  });

  it("every macro's name is a localised one, not its raw id", () => {
    // Macros without a slash entry (e.g. `table`) need a nameKey, or macroDisplayName falls back
    // to the raw id.
    const flat = (o: Record<string, unknown>, p = ""): Set<string> => {
      const out = new Set<string>();
      for (const [k, v] of Object.entries(o)) {
        if (v && typeof v === "object") for (const x of flat(v as Record<string, unknown>, `${p}${k}.`)) out.add(x);
        else out.add(`${p}${k}`);
      }
      return out;
    };
    const inEn = flat(en as unknown as Record<string, unknown>);
    const inJa = flat(ja as unknown as Record<string, unknown>);
    const nameless: string[] = [];
    for (const macro of registeredMacros()) {
      const id = macro.kind === "fence" ? macro.lang : macro.name;
      const key = (macro as { nameKey?: string }).nameKey ?? macro.slash?.labelKey;
      if (!key) nameless.push(`${id}: no nameKey and no palette label, its placeholder would show "${id}"`);
      else if (!inEn.has(key) || !inJa.has(key)) nameless.push(`${id}: ${key} is missing from ${inEn.has(key) ? "ja" : "en"}`);
    }
    expect(nameless).toEqual([]);
  });

  it("both locales carry every state, and the template puts the name and the detail together", () => {
    const states: MacroPlaceholderState[] = [
      "empty-edit", "empty-open", "empty-url", "empty-page",
      "loading", "no-host", "hidden", "invalid", "unreachable",
    ];
    for (const loc of [en, ja] as unknown as Array<{ macro: Record<string, string | Record<string, string>> }>) {
      for (const k of ["placeholder", "placeholderEmpty", "nextEdit", "nextOpen", "nextAddUrl", "nextAddPage",
        "stateLoading", "stateNoHost", "stateHidden", "stateInvalid", "stateUnreachable"]) {
        expect(loc.macro[k], k).toBeTruthy();
      }
      for (const tmpl of ["placeholder", "placeholderEmpty"]) {
        expect(loc.macro[tmpl] as string, `${tmpl} interpolates the macro's name`).toContain("{{name}}");
        expect(loc.macro[tmpl] as string, `${tmpl} interpolates the state`).toContain("{{detail}}");
      }
    }
    for (const s of states) {
      const out = macroPlaceholder("mermaid", s);
      expect(out, `${s} left an untranslated key on screen`).not.toContain("macro.");
      expect(out, `${s} did not name the macro`).toContain(en.palette.mermaid);
    }
  });

  it("labels a hidden page embed without saying why it is hidden", () => {
    // Denied, cyclic and missing embeds all read the same, so the label does not reveal whether
    // the page exists.
    const hidden = deniedEmbedLabel();
    expect(hidden.toLowerCase()).toContain(en.macro.name.pageEmbed);
    for (const leak of ["denied", "permission", "not found", "missing", "cycle", "exist", "private"]) {
      expect(hidden.toLowerCase(), `label must not contain "${leak}"`).not.toContain(leak);
    }
    expect(deniedEmbedLabel()).toBe(hidden);
    expect(hidden, "label comes from the shared template").toBe(macroPlaceholder("embed-page", "hidden"));
  });

  it("adds no placeholder text to a macro that renders normally", () => {
    const el = dispatchMacroRender(
      registeredMacros().find((m) => m.kind === "fence" && m.lang === "mermaid") as never,
      "graph TD;A-->B;",
      { theme: ctx },
    )!;
    const text = (el.textContent ?? "").trim();
    expect(text, "a rendered diagram has no placeholder text").toBe("");
  });

  it("starts with a capital letter, whatever the name is", () => {
    expect(macroPlaceholder("excalidraw", "unreachable")).toBe("Drawing: could not be loaded");
    expect(macroPlaceholder("embed-page", "hidden")).toBe("Page embed: cannot be shown");
  });
});
