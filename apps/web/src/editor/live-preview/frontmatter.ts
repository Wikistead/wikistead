import { WidgetType, type EditorView } from "@codemirror/view";
import i18n from "../../i18n";
import { ICON_CLOSE } from "../macros/md-render";
import { tagSuggestSource } from "./decorations";

// Lucide "chevron-down".
const FM_SUGGEST_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';


// Leading `---` YAML block, shown as a tag-chip row. The caret inside reveals the YAML. Editing chips
// rewrites the `tags:` line in one edit and leaves other fields alone.

export interface FrontmatterRange { from: number; to: number; inner: string }

// Must start at position 0 and be closed. A lone `---` is a thematic break.
export function parseFrontmatterRange(doc: string): FrontmatterRange | null {
  if (!/^---[ \t]*(\r?\n|$)/.test(doc)) return null;
  const lines = doc.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (/^(---|\.\.\.)[ \t]*\r?$/.test(lines[i]!)) {
      return { from: 0, to: lines.slice(0, i + 1).join("\n").length, inner: lines.slice(1, i).join("\n") };
    }
  }
  return null;
}

export interface FmTag { tag: string; display: string }
const TAG_MAX_LEN = 100;

function cleanTag(raw: string): string {
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  return s.slice(0, TAG_MAX_LEN);
}

// Reads `tags:` as inline array, dash list or scalar. Mirrors the server's extractFrontmatterTags
// (pages.ts) so the widget shows what publish indexes. `tag` is lowercased and `display` keeps casing.
export function parseFmTags(inner: string): FmTag[] {
  const lines = inner.split("\n");
  const raw: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^tags[ \t]*:[ \t]*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const rest = m[1]!.trim();
    if (rest.startsWith("[")) {
      const body = rest.endsWith("]") ? rest.slice(1, -1) : rest.slice(1);
      raw.push(...body.split(","));
    } else if (rest === "") {
      for (let j = i + 1; j < lines.length; j++) {
        const dm = /^[ \t]*-[ \t]+(.*)$/.exec(lines[j]!);
        if (!dm) break;
        raw.push(dm[1]!);
      }
    } else {
      raw.push(rest);
    }
    break;
  }
  const out: FmTag[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const display = cleanTag(r);
    if (!display) continue;
    const tag = display.toLowerCase();
    if (seen.has(tag)) continue;
    seen.add(tag);
    out.push({ tag, display });
  }
  return out;
}

// Quote a tag if the inline array needs it.
function yamlTag(display: string): string {
  return /[,\[\]"']/.test(display) || display !== display.trim() ? `"${display.replace(/"/g, '\\"')}"` : display;
}

// Rewrites `tags:` as one inline line, inserting it if absent. An empty list removes it.
export function setTagsInFrontmatter(block: string, tags: readonly string[]): string {
  const lines = block.split("\n");
  const tagsLine = tags.length > 0 ? `tags: [${tags.map(yamlTag).join(", ")}]` : null;
  // find the existing tags entry (line i .. j-1, dash-list continuation included)
  for (let i = 1; i < lines.length - 1; i++) {
    const m = /^tags[ \t]*:[ \t]*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    let j = i + 1;
    if (m[1]!.trim() === "") {
      while (j < lines.length - 1 && /^[ \t]*-[ \t]+/.test(lines[j]!)) j++;
    }
    const replaced = [...lines.slice(0, i), ...(tagsLine ? [tagsLine] : []), ...lines.slice(j)];
    return replaced.join("\n");
  }
  if (!tagsLine) return block;
  return [lines[0]!, tagsLine, ...lines.slice(1)].join("\n");
}

// The "Tags" row. Interactive children stop mousedown. ignoreEvent=true would also swallow keydown and
// break Escape.
export class FrontmatterWidget extends WidgetType {
  constructor(readonly src: string, readonly canEdit: boolean, readonly selected: boolean) { super(); }
  eq(o: FrontmatterWidget) { return o.src === this.src && o.canEdit === this.canEdit && o.selected === this.selected; }

  private write(view: EditorView, tags: string[]) {
    const range = parseFrontmatterRange(view.state.doc.toString());
    if (!range) return; // removed by a remote edit
    view.dispatch({ changes: { from: range.from, to: range.to, insert: setTagsInFrontmatter(view.state.doc.sliceString(range.from, range.to), tags) } });
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-frontmatter";
    wrap.setAttribute("data-testid", "frontmatter-widget");
    // The shared selection ring class. No CSS targets a widget-specific one.
    if (this.selected) wrap.classList.add("cm-lp-atom-sel");
    wrap.contentEditable = "false";
    const range = parseFrontmatterRange(this.src);
    const tags = range ? parseFmTags(range.inner) : [];
    // A block with only the page icon shows nothing to viewers.
    if (!this.canEdit && tags.length === 0 && range && range.inner.split("\n").every((l) => !l.trim() || /^icon[ \t]*:/.test(l))) {
      const blank = document.createElement("div");
      blank.setAttribute("data-testid", "frontmatter-widget");
      blank.setAttribute("data-icon-only", "");
      blank.contentEditable = "false";
      return blank;
    }
    const label = document.createElement("span");
    label.className = "cm-lp-frontmatter-label";
    label.textContent = i18n.t("frontmatter.tagsLabel");
    wrap.appendChild(label);
    for (const t of tags) {
      const chip = document.createElement("span");
      chip.className = "cm-lp-frontmatter-chip";
      chip.setAttribute("data-testid", `fm-tag-${t.tag}`);
      const txt = document.createElement("span");
      txt.textContent = t.display;
      chip.appendChild(txt);
      if (this.canEdit) {
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "cm-lp-frontmatter-remove";
        rm.setAttribute("data-testid", `fm-tag-remove-${t.tag}`);
        rm.setAttribute("aria-label", `remove ${t.display}`);
        rm.innerHTML = ICON_CLOSE; // trusted constant SVG
        // Keep CM from moving the caret or treating this as an atom click.
        rm.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
        rm.addEventListener("click", (e) => {
          e.preventDefault(); e.stopPropagation();
          this.write(view, tags.filter((x) => x.tag !== t.tag).map((x) => x.display));
        });
        chip.appendChild(rm);
      }
      wrap.appendChild(chip);
    }
    if (!this.canEdit && tags.length === 0) {
      const empty = document.createElement("span");
      empty.className = "cm-lp-frontmatter-empty";
      empty.textContent = i18n.t("frontmatter.empty");
      wrap.appendChild(empty);
    }
    if (this.canEdit) {
      const input = document.createElement("input");
      input.className = "cm-lp-frontmatter-input";
      input.setAttribute("data-testid", "fm-tag-input");
      input.placeholder = i18n.t("frontmatter.addTag");
      // Own autocomplete, because a <datalist> popup cannot be controlled or styled. There is no suggest
      // hook on guest and template surfaces.
      const suggest = view.state.facet(tagSuggestSource);
      const inputRow = document.createElement("span");
      inputRow.className = "cm-lp-fm-inputrow";
      inputRow.appendChild(input);
      const addTag = (raw: string) => {
        const v = cleanTag(raw);
        if (v && !tags.some((t) => t.tag === v.toLowerCase())) {
          this.write(view, [...tags.map((t) => t.display), v]);
        }
        input.value = "";
      };
      let suggestKeys: ((e: KeyboardEvent) => boolean) | null = null;
      if (suggest) {
        const box = document.createElement("div");
        box.className = "cm-lp-fm-suggest";
        box.setAttribute("data-testid", "fm-tag-suggest");
        box.style.display = "none";
        let items: string[] = [];
        let active = -1;
        let openState = false;
        let seq = 0;
        let debounce: ReturnType<typeof setTimeout> | null = null;
        const render = () => {
          box.replaceChildren();
          if (!openState || items.length === 0) { box.style.display = "none"; return; }
          box.style.display = "";
          items.forEach((d, i) => {
            const row = document.createElement("button");
            row.type = "button";
            row.className = i === active ? "cm-lp-fm-suggest-item cm-lp-fm-suggest-active" : "cm-lp-fm-suggest-item";
            row.setAttribute("data-testid", "fm-tag-suggest-item");
            row.textContent = d; // user text: textContent only
            row.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); }); // keep CM from taking the click
            row.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); addTag(d); });
            box.appendChild(row);
          });
        };
        const close = () => { openState = false; active = -1; render(); };
        const fetchAndOpen = (q: string) => {
          const my = ++seq;
          void suggest(q).then((res) => {
            if (my !== seq || res == null) return;
            const have = new Set(tags.map((t) => t.tag));
            items = res.map((r) => r.display).filter((d) => !have.has(d.toLowerCase()));
            active = items.length ? 0 : -1;
            openState = true;
            render();
          });
        };
        const trigger = document.createElement("button");
        trigger.type = "button";
        trigger.className = "cm-lp-fm-suggest-trigger";
        trigger.setAttribute("data-testid", "fm-tag-suggest-open");
        trigger.setAttribute("aria-label", i18n.t("frontmatter.suggestOpen"));
        trigger.innerHTML = FM_SUGGEST_ICON; // trusted constant (no user input)
        trigger.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); }); // keep CM from taking the click
        trigger.addEventListener("click", (e) => {
          e.preventDefault(); e.stopPropagation();
          if (openState) { close(); return; }
          input.focus();
          fetchAndOpen(input.value.trim());
        });
        input.addEventListener("focus", () => fetchAndOpen(input.value.trim()));
        input.addEventListener("input", () => {
          if (debounce) clearTimeout(debounce);
          debounce = setTimeout(() => fetchAndOpen(input.value.trim()), 120);
        });
        // Delay so a click on an item lands first.
        input.addEventListener("blur", () => { setTimeout(close, 150); });
        suggestKeys = (e: KeyboardEvent) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            if (!openState) { fetchAndOpen(input.value.trim()); return true; }
            if (items.length) {
              active = (active + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
              render();
            }
            return true;
          }
          if (e.key === "Enter" && openState && active >= 0 && items[active]) {
            addTag(items[active]!);
            close();
            return true;
          }
          if (e.key === "Escape" && openState) {
            close();
            return true; // first Esc closes the popup, and a second one blurs (below)
          }
          return false;
        };
        inputRow.appendChild(trigger);
        inputRow.appendChild(box);
      }
      input.addEventListener("mousedown", (e) => { e.stopPropagation(); });
      input.addEventListener("keydown", (e) => {
        e.stopPropagation(); // keep typing away from CM keymaps, including vim
        if (suggestKeys && suggestKeys(e)) { e.preventDefault(); return; }
        if (e.key === "Enter") {
          addTag(input.value);
          e.preventDefault();
        } else if (e.key === "Escape") {
          input.blur();
          view.focus();
          e.preventDefault();
        }
      });
      wrap.appendChild(inputRow);
    }
    return wrap;
  }

  ignoreEvent(e: Event) {
    // Input and button events stay in the widget.
    const t = e.target as HTMLElement | null;
    return !!t && (t.tagName === "INPUT" || t.tagName === "BUTTON");
  }
}
