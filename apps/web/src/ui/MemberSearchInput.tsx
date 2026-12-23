import { Input } from "./Input";
// memberLabel is the one wording for a member the product cannot name.
import { memberLabel } from "./principal-label";

// Shared member-typeahead input (space members tab, page permission grant and restrict inputs).
// Presentation only: the caller owns the query, fetches candidates from its own view-gated endpoint and
// decides what a pick means. Raw input such as a pasted sub is still accepted.
export interface MemberCandidate {
  sub: string;
  displayName: string | null;
}

export function MemberSearchInput(props: {
  query: string;
  onQueryChange: (q: string) => void;
  picked: { grantee: string; label: string } | null;
  onPick: (c: MemberCandidate | null) => void;
  candidates: MemberCandidate[];
  placeholder: string;
  ariaLabel: string;
  inputTestId: string;
  listTestId: string;
  itemTestId: string;
  /** Translated label for a candidate with no name (this component has no i18n of its own). */
  unknownMemberLabel: string;
  inputSize?: "sm" | undefined;
}) {
  const { query, onQueryChange, picked, onPick, candidates } = props;
  return (
    <div className="relative min-w-0 flex-1">
      <Input
        className="w-full"
        inputSize={props.inputSize}
        data-testid={props.inputTestId}
        value={picked ? picked.label : query}
        placeholder={props.placeholder}
        aria-label={props.ariaLabel}
        onChange={(e) => { onPick(null); onQueryChange(e.target.value); }}
      />
      {!picked && query.trim().length > 0 && candidates.length > 0 && (
        <ul className="absolute left-0 right-0 top-[calc(100%+2px)] z-20 m-0 max-h-60 list-none overflow-y-auto rounded-md border border-border bg-panel p-1 shadow-md" data-testid={props.listTestId}>
          {candidates.map((c) => (
            <li key={c.sub}>
              <button
                type="button"
                className="flex w-full cursor-pointer flex-col gap-px rounded-sm border-none bg-transparent px-2 py-1.5 text-left text-foreground hover:bg-panel-2"
                data-testid={props.itemTestId}
                onClick={() => onPick(c)}
              >
                {/* Shows the name. The sub is what is sent (`user:<sub>`) and the fallback label. */}

                <span className="text-sm">{memberLabel(c.sub, c.displayName, props.unknownMemberLabel)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
