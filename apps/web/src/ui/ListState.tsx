import type { ReactNode } from "react";
import { LoadFailed } from "./LoadFailed";

// Renders loading, failure, empty or content for a query, so a failed fetch is never drawn as an empty
// list. `loading` is optional: some surfaces (RelatedPanel's sections) have no loading state and let
// `isEmpty(fallback)` decide.
export interface ListStateQuery<T> {
  isLoading?: boolean;
  isError: boolean;
  error?: unknown;
  data: T | undefined;
  refetch?: () => unknown;
}

export function ListState<T>({
  query,
  fallback,
  isEmpty,
  loading,
  empty,
  variant = "inline",
  testId = "load-failed",
  children,
}: {
  query: ListStateQuery<T>;
  /** Stands in for `query.data` before it arrives or on failure, so `isEmpty`/`children` never see undefined. */
  fallback: T;
  isEmpty: (data: T) => boolean;
  loading?: ReactNode;
  empty: ReactNode;
  variant?: "inline" | "page";
  testId?: string;
  children: (data: T) => ReactNode;
}) {
  if (loading !== undefined && query.isLoading) return <>{loading}</>;
  if (query.isError) {
    return <LoadFailed testId={testId} variant={variant} error={query.error} onRetry={query.refetch ? () => { void query.refetch!(); } : undefined} />;
  }
  const data = query.data ?? fallback;
  if (isEmpty(data)) return <>{empty}</>;
  return <>{children(data)}</>;
}
