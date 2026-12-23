import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CopyButton } from "./CopyButton";
import { PANEL } from "./panel";

// A DNS record the user has to publish (custom hostnames, auto-enrolment email domains). Host and
// value copy separately, as DNS panels take them in separate boxes. A stacked list, so long TXT
// values are not squeezed as they would be in a table.
export interface DnsRecord {
  /** The record type as it appears in a DNS panel's dropdown (TXT, CNAME). */
  type: string;
  host: string;
  value: string;
}

export function DnsRecordTable({
  record,
  hint,
  testId,
  valueCopyLabel,
}: {
  record: DnsRecord;
  /** The instruction above the record ("publish this record, then verify"). */
  hint: ReactNode;
  /** Prefix for every part's test id: `${testId}`, `${testId}-host`, `${testId}-host-copy`, ... */
  testId: string;
  /** What the value's copy button says when the value needs a more specific name (a CNAME's target). */
  valueCopyLabel?: string;
}) {
  const { t } = useTranslation();
  const fields = [
    { key: "type", label: t("adminDomains.dnsTypeLabel"), value: record.type, copy: null, className: "uppercase" },
    { key: "host", label: t("adminDomains.dnsHostLabel"), value: record.host, copy: t("adminDomains.copyHost"), className: "" },
    { key: "value", label: t("adminDomains.dnsValueLabel"), value: record.value, copy: valueCopyLabel ?? t("adminDomains.copyValue"), className: "" },
  ];
  // Spans (no divs), because both callers place this inside a list row's inline content.
  return (
    <span className={`mt-2 block ${PANEL}`} data-testid={testId}>
      <span className="block text-xs text-fg-dim">{hint}</span>
      {fields.map((f) => (
        <span key={f.key} className="mt-2 block">
          <span className="block text-[length:var(--text-xs)] uppercase tracking-[0.03em] text-fg-dim"
            data-testid={`${testId}-${f.key}-label`}>{f.label}</span>
          <span className="flex min-h-[2rem] flex-wrap items-center gap-1">
            <code className={`break-all text-sm ${f.className}`} data-testid={`${testId}-${f.key}`}>{f.value}</code>
            {f.copy && <CopyButton value={f.value} testId={`${testId}-${f.key}-copy`} label={f.copy} />}
          </span>
        </span>
      ))}
    </span>
  );
}
