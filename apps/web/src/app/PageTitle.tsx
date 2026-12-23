import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

// Large page title above the body. Editors click to rename (the server re-checks page#edit).
const wrap = "box-border w-full min-w-0";
// break-words wraps long tokens and CJK. Uses the prose font (--font-body).
// No `display` here, because it would override the line clamp below.
const title = "m-0 w-full text-[30px] font-bold leading-tight tracking-[-0.02em] text-foreground break-words [overflow-wrap:anywhere] [font-family:var(--font-body)]";
// The static title is clamped to two lines. The full title shows on hover and in the rename textarea.
const clamp = "line-clamp-2";

// The rename field is a textarea (not an input) so editing a long title wraps too.
export function PageTitle({ title: value, onRename }: { title: string; onRename?: (title: string) => void }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const taRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);

  // Auto-grow the rename textarea to fit its wrapped content (no inner scroll).
  const grow = (el: HTMLTextAreaElement | null) => { if (el) { el.style.height = "auto"; el.style.height = `${el.scrollHeight}px`; } };
  useEffect(() => { if (editing) grow(taRef.current); }, [editing, draft]);

  const commit = () => {
    const next = draft.trim();
    setEditing(false);
    if (next && next !== value && onRename) onRename(next);
  };

  return (
    <div className={wrap}>
      {editing ? (
        <textarea
          ref={taRef}
          // Focus ring as in ui/input.tsx.
          className={`${title} block resize-none overflow-hidden rounded-sm border border-border bg-background px-1.5 outline-none focus-visible:border-[var(--accent)] focus-visible:ring-[3px] focus-visible:ring-ring/50`}
          data-testid="page-title-input"
          rows={1}
          autoFocus
          value={draft}
          aria-label={t("dialogs.renamePageTitle")}
          onChange={(e) => setDraft(e.target.value.replace(/\n/g, ""))} // no newlines, since Enter commits
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); commit(); }
            else if (e.key === "Escape") { setDraft(value); setEditing(false); }
          }}
          onBlur={commit}
        />
      ) : onRename ? (
        <button type="button" className={`${title} cursor-text text-left ${clamp}`} data-testid="page-title" data-tip={value || t("dialogs.renamePageTitle")}
          onClick={() => { setDraft(value); setEditing(true); }}>
          {value || t("common.untitled")}
        </button>
      ) : (
        <h1 className={`${title} ${clamp}`} data-testid="page-title" data-tip={value}>{value || t("common.untitled")}</h1>
      )}
    </div>
  );
}
