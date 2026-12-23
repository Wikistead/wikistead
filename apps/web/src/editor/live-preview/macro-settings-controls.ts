import { MACRO_CONTROL_KINDS, type MacroControl, type MacroSettingValues, type MacroSettings, type MacroSource } from "../macros/registry";

// Host side of declarative macro settings: renders the declared controls and writes back through the
// macro's `write`, so the macro never touches the DOM or document. Unknown control kinds are skipped,
// and every macro-supplied string is set as text, never markup.

export interface MacroSettingsPanel {
  readonly dom: HTMLElement;
  destroy(): void;
}

const KNOWN = new Set<string>(MACRO_CONTROL_KINDS);

function labelled(text: string, control: HTMLElement): HTMLLabelElement {
  const label = document.createElement("label");
  label.className = "cm-lp-macro-setting";
  const span = document.createElement("span");
  span.className = "cm-lp-macro-setting-label";
  span.textContent = text; // text, never markup
  label.append(span, control);
  return label;
}

function buildControl(c: MacroControl, values: MacroSettingValues, onChange: (key: string, value: string | boolean) => void): HTMLElement | null {
  switch (c.kind) {
    case "select": {
      const el = document.createElement("select");
      el.dataset.testid = `macro-setting-${c.key}`;
      for (const o of c.options) {
        const opt = document.createElement("option");
        opt.value = o.value;
        opt.textContent = o.label;
        el.append(opt);
      }
      el.value = String(values[c.key] ?? "");
      el.addEventListener("change", () => onChange(c.key, el.value));
      return labelled(c.label, el);
    }
    case "toggle": {
      const el = document.createElement("input");
      el.type = "checkbox";
      el.dataset.testid = `macro-setting-${c.key}`;
      el.checked = values[c.key] === true;
      el.addEventListener("change", () => onChange(c.key, el.checked));
      return labelled(c.label, el);
    }
    case "text":
    case "lineRange": {
      const el = document.createElement("input");
      el.type = "text";
      el.dataset.testid = `macro-setting-${c.key}`;
      if (c.placeholder) el.placeholder = c.placeholder;
      el.value = String(values[c.key] ?? "");
      // commit on change (blur / Enter), and each write is one document edit
      el.addEventListener("change", () => onChange(c.key, el.value));
      return labelled(c.label, el);
    }
    default:
      return null; // unreachable for known kinds. The guard below covers unknown ones.
  }
}

// `onWrite` receives the macro's rewritten source, which the host applies as one edit.
export function renderMacroSettings(
  settings: MacroSettings,
  source: MacroSource,
  onWrite: (next: MacroSource) => void,
): MacroSettingsPanel {
  const dom = document.createElement("div");
  dom.className = "cm-lp-macro-settings";
  dom.dataset.testid = "macro-settings";

  let values = settings.read(source);
  const onChange = (key: string, value: string | boolean) => {
    values = { ...values, [key]: value };
    onWrite(settings.write(source, values));
  };

  for (const c of settings.controls) {
    if (!KNOWN.has(c.kind)) continue;
    const el = buildControl(c, values, onChange);
    if (el) dom.append(el);
  }

  return {
    dom,
    destroy() {
      dom.remove();
    },
  };
}
