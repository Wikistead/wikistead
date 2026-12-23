// Group name input with completion, shared by the space and tenant member screens. It completes
// known IdP group names but also accepts a name nobody carries yet, and says when it is unconfirmed.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "../ui/Input";

export function GroupPicker({
  value, onChange, known, testId, ariaLabel,
}: {
  value: string;
  onChange: (name: string) => void;
  known: readonly string[];
  /** `${testId}-name` types, `${testId}-list`/`-item` complete, `${testId}-unconfirmed` is the note. */
  testId: string;
  ariaLabel: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const typed = value.trim();
  const isKnown = known.some((g) => g.toLowerCase() === typed.toLowerCase());
  // An exact match hides the list, and an empty field shows nothing so the whole directory is never dumped.
  const matches = typed && !isKnown
    ? known.filter((g) => g.toLowerCase().includes(typed.toLowerCase())).slice(0, 8)
    : [];

  // The note and the list are absolutely positioned so showing them never resizes the row.
  const suggesting = open && matches.length > 0;
  return (
    // `flex-1`, like MemberSearchInput's wrapper, so switching between them does not change the width.
    <span className="relative block min-w-0 flex-1">
        <Input
          inputSize="sm"
          value={value}
          onChange={(e) => { onChange(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          // Delay closing so a click on a suggestion still registers.
          onBlur={() => window.setTimeout(() => setOpen(false), 120)}
          placeholder={t("spaceMembers.groupNamePlaceholder")}
          aria-label={ariaLabel}
          data-testid={`${testId}-name`}
        />
        {suggesting && (
          <ul
            className="absolute left-0 right-0 top-[calc(100%+2px)] z-20 m-0 max-h-60 list-none overflow-y-auto rounded-md border border-border bg-panel p-1 shadow-md"
            data-testid={`${testId}-list`}
          >
            {matches.map((g) => (
              <li key={g}>
                <button
                  type="button"
                  className="w-full cursor-pointer rounded-sm border-none bg-transparent px-2 py-1.5 text-left text-sm text-foreground hover:bg-panel-2"
                  data-testid={`${testId}-item`}
                  onClick={() => { onChange(g); setOpen(false); }}
                >
                  {g}
                </button>
              </li>
            ))}
          </ul>
        )}
        {typed !== "" && !isKnown && !suggesting && (
          // An unknown name is still valid: the grant applies once someone in that group signs in.
          // Hidden while suggestions are open, so a half-typed name is not called unconfirmed.
          <span
            className="absolute left-0 top-[calc(100%+2px)] z-10 w-max max-w-[22rem] text-[length:var(--text-xs)] text-fg-dim"
            data-testid={`${testId}-unconfirmed`}
          >
            {t("spaceMembers.groupUnconfirmed")}
          </span>
        )}
    </span>
  );
}
