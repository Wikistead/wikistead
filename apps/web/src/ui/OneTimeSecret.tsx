import type React from "react";
import { useTranslation } from "react-i18next";
import { CopyButton } from "./CopyButton";
import { PANEL_ACCENT } from "./panel";

// Shows a secret that will not be shown again (API keys, invite links, password-setup links, recovery
// codes) with a copy button and a "copy it now" sentence. The kind of secret belongs in the dialog title;
// `note` carries caller-specific details, such as whether the mail was sent.
export function OneTimeSecret({ value, note, testId, grouped }: {
  value: string;
  note?: React.ReactNode;
  testId?: string;
  /** Display the value larger, in groups of four, for a secret meant to be typed instead of pasted. */
  grouped?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      className={`my-3.5 ${PANEL_ACCENT}`}
      data-testid={testId ?? "one-time-secret"}
    >
      <p className="text-xs text-fg-dim">{t("common.copyOnce")}</p>
      <div className="flex items-center gap-2">
        {/* Long secrets wrap so the whole value is visible. `grouped` is display only, and the copied value
            is the raw one. `whitespace-pre-wrap` keeps multi-line sets such as recovery codes. */}
      <code
        className={`flex-1 whitespace-pre-wrap font-mono [overflow-wrap:anywhere] ${grouped ? "text-sm tracking-wider" : "text-xs"}`}
        data-testid={testId ? `${testId}-value` : undefined}
      >{grouped ? value.replace(/(.{4})/g, "$1 ").trim() : value}</code>
        <CopyButton value={value} testId={testId ? `${testId}-copy` : "one-time-secret-copy"} />
      </div>
      {note && <p className="mt-1 text-xs text-fg-dim" data-testid={testId ? `${testId}-note` : undefined}>{note}</p>}
    </div>
  );
}
