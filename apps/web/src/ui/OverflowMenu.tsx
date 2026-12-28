import { Check, MoreHorizontal } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { IconButton } from "./Button";
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent,
} from "../components/ui/dropdown-menu";

// A ••• overflow menu (Radix DropdownMenu) for secondary page actions. Radix's keyboard model applies.
//   - `group`: consecutive items with the same group form a block, with a separator where it changes.
//     Items are not re-sorted.
//   - `children`: the item opens a one-level submenu. Selecting a child calls `onSelect` with the
//     child's value.
export interface OverflowLeaf {
  value: string;
  label: string;
  icon?: ReactNode;
  testId?: string;
  danger?: boolean;
  disabled?: boolean; // grayed out + not selectable (e.g. a temporarily-sealed action)
  hint?: string; // tooltip (data-tip), e.g. why an item is disabled
  checked?: boolean; // toggle item (e.g. comments panel), with a trailing ✓ when on
  group?: string; // block this item belongs to. A separator is drawn between differing groups
}

export interface OverflowItem extends OverflowLeaf {
  children?: OverflowLeaf[]; // one level of submenu
}

/** Where separators go: before each item whose group differs from the previous one. */
export function separatorBefore(items: readonly Pick<OverflowLeaf, "group">[]): boolean[] {
  return items.map((it, i) => i > 0 && (it.group ?? "") !== (items[i - 1]!.group ?? ""));
}

function LeafItem({ it, onSelect }: { it: OverflowLeaf; onSelect: (value: string) => void }) {
  return (
    <DropdownMenuItem
      onSelect={() => { if (!it.disabled) onSelect(it.value); }}
      disabled={it.disabled}
      data-tip={it.hint}
      data-testid={it.testId}
      data-danger={it.danger ? "" : undefined}
      data-checked={it.checked ? "" : undefined}
      // Spread only for a toggle: a `role={undefined}` would erase the menu item's own role.
      {...(it.checked === undefined ? {} : { role: "menuitemcheckbox", "aria-checked": it.checked })}
      variant={it.danger ? "destructive" : "default"}
    >
      {it.icon}
      {it.label}
      {/* A toggle item shows its on state with a trailing check (state is shown by icon, never colour). */}
      {it.checked && <Check size={14} className="ml-auto text-[var(--accent)]" />}
    </DropdownMenuItem>
  );
}

function Items({ items, onSelect, nested = false }: { items: readonly OverflowItem[]; onSelect: (value: string) => void; nested?: boolean }) {
  const sep = separatorBefore(items);
  return (
    <>
      {items.map((it, i) => (
        <Fragment key={it.value}>
          {sep[i] && <DropdownMenuSeparator />}
          {/* One level only: every item inside a submenu is a leaf. */}
          {!nested && it.children?.length
            ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger disabled={it.disabled} data-tip={it.hint} data-testid={it.testId}>
                  {it.icon}
                  {it.label}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent data-testid={it.testId ? `${it.testId}-submenu` : undefined}>
                  <Items items={it.children} onSelect={onSelect} nested />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )
            : <LeafItem it={it} onSelect={onSelect} />}
        </Fragment>
      ))}
    </>
  );
}

export function OverflowMenu({
  items,
  onSelect,
  label = "More actions",
  testId = "page-overflow",
  triggerClassName,
  onOpenChange,
}: {
  items: OverflowItem[];
  onSelect: (value: string) => void;
  label?: string;
  testId?: string;
  triggerClassName?: string;
  onOpenChange?: (open: boolean) => void; // lets the host defer per-item data until the menu opens
}) {
  return (
    <DropdownMenu modal={false} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <IconButton aria-label={label} data-tip={label} data-testid={`${testId}-trigger`} className={triggerClassName}>
          <MoreHorizontal size={16} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid={testId}>
        <Items items={items} onSelect={onSelect} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
