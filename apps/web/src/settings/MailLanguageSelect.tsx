import { LANGS, type Lang } from "../i18n";
import { Select } from "../ui/Select";

/** The mail-language picker, for a member and for a workspace: "no choice" (null) first, then every language mail is written in. */
export function MailLanguageSelect({ value, onChange, noneLabel, labelOf, ariaLabel, testId, disabled }: {
  value: string | null;
  onChange: (v: Lang | null) => void;
  noneLabel: string;
  labelOf: (l: Lang) => string;
  ariaLabel: string;
  testId: string;
  disabled?: boolean;
}) {
  return (
    <Select
      value={value ?? ""}
      onChange={(v) => onChange(v === "" ? null : (v as Lang))}
      ariaLabel={ariaLabel}
      testId={testId}
      disabled={disabled}
      options={[{ value: "", label: noneLabel }, ...LANGS.map((l) => ({ value: l, label: labelOf(l) }))]}
    />
  );
}
