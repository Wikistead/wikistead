import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { X } from "lucide-react";
import { cn } from "../lib/utils";

// A list of short values entered one at a time, each shown as a removable chip.
//   - Enter or a comma commits the typed value (trimmed, with duplicates and empty entries dropped),
//   - pasting "a, b, c" or one value per line adds each;
//   - Backspace in an empty field removes the last chip;
//   - blur commits the typed value, so Save does not drop it;
//   - removing a chip moves focus to the next chip's button, or the field after the last one.
// `id` / `aria-describedby` / `aria-invalid` go on the text input, matching SettingsField's render form.
export function splitChipText(text: string): string[] {
  return text.split(/[,\r\n]/).map((s) => s.trim()).filter(Boolean);
}

export function addChips(current: string[], text: string): string[] {
  const next = [...current];
  for (const v of splitChipText(text)) if (!next.includes(v)) next.push(v);
  return next;
}

export function ChipInput({
  value,
  onChange,
  chipRemoveLabel,
  listLabel,
  placeholder,
  disabled,
  testId,
  id,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
}: {
  value: string[];
  onChange: (next: string[]) => void;
  /** Accessible name for a chip's remove button, e.g. `Remove engineering`. */
  chipRemoveLabel: (chip: string) => string;
  /** Accessible name for the list of chips. */
  listLabel: string;
  placeholder?: string;
  disabled?: boolean;
  /** Lands on the text input. Each chip is `${testId}-chip`, its button `${testId}-chip-remove`. */
  testId?: string;
  id?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: true;
}) {
  const [draft, setDraft] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Index of the chip that was just removed. Focus lands on whatever now sits there once it renders.
  const focusAfterRemove = useRef<number | null>(null);
  useEffect(() => {
    const i = focusAfterRemove.current;
    if (i === null) return;
    focusAfterRemove.current = null;
    const buttons = rootRef.current?.querySelectorAll<HTMLButtonElement>("[data-chip-remove]");
    (buttons?.[i] ?? inputRef.current)?.focus();
  }, [value]);
  const dropChipAt = (i: number) => {
    focusAfterRemove.current = i;
    onChange(value.filter((_, j) => j !== i));
  };
  const commit = (text: string) => {
    const next = addChips(value, text);
    if (next.length !== value.length) onChange(next);
    setDraft("");
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" || e.key === ",") {
      // Enter must not submit an enclosing form, and the comma must not land in the field.
      e.preventDefault();
      commit(draft);
    } else if (e.key === "Backspace" && draft === "" && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!/[,\r\n]/.test(text)) return;
    e.preventDefault();
    commit(draft + text);
  };
  return (
    <div
      ref={rootRef}
      className={cn(
        "flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border border-input bg-transparent px-1.5 py-1 shadow-xs transition-[color,box-shadow] dark:bg-input/30",
        "focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
        invalid && "border-destructive",
        disabled && "cursor-not-allowed opacity-50",
      )}
    >
      {value.length > 0 && (
        <ul aria-label={listLabel} className="m-0 flex list-none flex-wrap gap-1 p-0">
          {value.map((chip, i) => (
            <li key={chip} data-testid={testId ? `${testId}-chip` : undefined}
              className="inline-flex max-w-full items-center gap-0.5 rounded-sm border border-border bg-panel py-0.5 pl-2 pr-0.5 text-sm">
              <span className="min-w-0 [overflow-wrap:anywhere]">{chip}</span>
              <button
                type="button"
                aria-label={chipRemoveLabel(chip)}
                disabled={disabled}
                data-testid={testId ? `${testId}-chip-remove` : undefined}
                data-chip-remove=""
                onClick={() => dropChipAt(i)}
                className="inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-sm text-fg-dim hover:bg-panel-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-default"
              >
                <X aria-hidden size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <input
        ref={inputRef}
        id={id}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        data-testid={testId}
        value={draft}
        disabled={disabled}
        placeholder={value.length === 0 ? placeholder : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={() => { if (draft.trim()) commit(draft); }}
        className="h-7 min-w-[8rem] flex-1 bg-transparent px-1.5 text-base outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed md:text-sm"
      />
    </div>
  );
}
