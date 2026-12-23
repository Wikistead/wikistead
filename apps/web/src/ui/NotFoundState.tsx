import { FileQuestion, House } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button } from "./Button";
import { EmptyState } from "./EmptyState";

// The not-found body for page and space routes, using EmptyState's page layout (centred like
// LoadFailed's page variant) with an optional way home. The caller supplies the wording, which must be
// the same for "deleted" and "not allowed" so existence is not revealed.
export function NotFoundState({
  message,
  homeLabel,
  "data-testid": testId,
}: {
  message: string;
  /** When given, a button back to "/". Omit where the visitor has no home (public). */
  homeLabel?: string;
  "data-testid": string;
}) {
  const navigate = useNavigate();
  return (
    <EmptyState
      icon={FileQuestion}
      message={message}
      data-testid={testId}
      action={homeLabel && (
        <Button size="sm" onClick={() => navigate("/")}>
          <House size={14} aria-hidden="true" />
          {homeLabel}
        </Button>
      )}
    />
  );
}
