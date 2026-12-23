// Macro `htmlRender` functions return SafeHtml, so HTML has to be built with
// the escaping `html` tag or the explicit `unsafeHtml`. It is a class (a branded string would not do)
// so `html` can splice already-safe fragments without escaping them twice.

export class SafeHtml {
  // Use html`` or unsafeHtml() instead of constructing directly.
  /** @internal */ constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

// Escapes quotes too, so the result is safe inside attribute values.
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Escapes every interpolation except nested SafeHtml values, which are inserted as-is.
export function html(strings: TemplateStringsArray, ...values: (string | number | SafeHtml)[]): SafeHtml {
  let out = strings[0] ?? "";
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    out += (v instanceof SafeHtml ? v.value : escapeHtml(String(v))) + (strings[i + 1] ?? "");
  }
  return new SafeHtml(out);
}

export function joinSafe(parts: readonly SafeHtml[], sep = ""): SafeHtml {
  return new SafeHtml(parts.map((p) => p.value).join(sep));
}

// For strings that are already safe HTML (sanitized output, fixed markup, `:::table` bodies).
// Never use it for unescaped user text.
export function unsafeHtml(alreadySafe: string): SafeHtml {
  return new SafeHtml(alreadySafe);
}
