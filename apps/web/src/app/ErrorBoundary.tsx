import { Component, type ErrorInfo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";

// Catches render errors, most often a lazy chunk that is gone after a new release while the tab stayed
// open. Without it the page goes blank. Used at the root (main.tsx) and around the lazy routes.
// Chunk-load failures are recognised by message, since browsers throw plain Errors with their own wording.
function isChunkLoadError(error: unknown): boolean {
  // raw-error-ok: matched against the browsers' chunk-failure wording, never shown to the user
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /dynamically imported module|failed to fetch dynamically|loading chunk|importing a module script failed|chunkloaderror/i.test(text);
}

export const ROOT_TEST_ID = "app-error-boundary";

function Fallback({ error, testId }: { error: Error; testId: string }) {
  const { t } = useTranslation();
  const chunk = isChunkLoadError(error);
  return (
    <div
      role="alert"
      data-testid={testId}
      className="flex min-h-[16rem] w-full flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <span className="text-base font-medium">{t("errorBoundary.title")}</span>
      <span className="max-w-md text-sm text-fg-dim">
        {t(chunk ? "errorBoundary.chunkFailed" : "errorBoundary.generic")}
      </span>
      <Button
        variant="primary"
        data-testid={`${testId}-reload`}
        onClick={() => { window.location.reload(); }}
      >
        {t("errorBoundary.reload")}
      </Button>
    </div>
  );
}

interface Props {
  children: ReactNode;
  testId?: string;
}
interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    // raw-error-ok: wraps a non-Error throw for the fallback, which shows only translated copy
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Log it, since nothing else reports this failure.
    console.error("[ErrorBoundary]", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return <Fallback error={this.state.error} testId={this.props.testId ?? ROOT_TEST_ID} />;
    }
    return this.props.children;
  }
}
