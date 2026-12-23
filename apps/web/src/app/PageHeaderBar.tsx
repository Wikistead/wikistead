import type { ReactNode } from "react";
import { PageHeaderActions, useMediaQuery, type PageControlsProps } from "./PageControls";

// The page header row, spanning the page and any open right panel: breadcrumbs left, presence and
// actions right. Actions fold into a menu below 1024px, ancestors below 768px.
export const HEADER_FOLD_QUERY = "(min-width: 1024px)";

export function PageHeaderBar({ controls, leading, presence }: { controls: PageControlsProps; leading?: ReactNode; presence?: ReactNode }) {
  const roomy = useMediaQuery(HEADER_FOLD_QUERY);
  return (
    <div
      data-print-hide
      data-testid="page-header"
      className="flex h-[var(--page-header-h)] flex-none items-center gap-2 bg-[var(--bg)] px-3"
    >
      <div className="flex min-w-0 flex-1 items-center">{leading}</div>
      <PageHeaderActions {...controls} folded={!roomy} presence={presence} />
    </div>
  );
}
