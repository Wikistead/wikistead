import type { ReactNode } from "react";
import { TenantBrand } from "./BrandLockup";
import { ThemeToggle } from "./ThemeToggle";
import { LanguageToggle } from "./LanguageToggle";
import { useBranding } from "../data/queries";

// The card shared by every signed-out screen (sign-in, admin sign-in, invitation, password reset),
// headed by the tenant brand so users can tell they are in the right workspace.
export function AuthCard({ children, testId, footer, brandTestIds }: {
  children: ReactNode;
  testId: string;
  /** Rendered below the card, e.g. a small secondary link. */
  footer?: ReactNode;
  /** The login card keeps its historical brand test ids, and the other screens use neutral ones. */
  brandTestIds?: { logo: string; name: string };
}) {
  const branding = useBranding();
  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="flex items-center gap-1 px-4 py-3">
        <div className="flex-1" />
        <LanguageToggle />
        <ThemeToggle />
      </header>
      <main className="flex flex-1 flex-col items-center justify-center px-4 pb-16">
        <div className="w-full max-w-sm rounded-lg border border-border bg-panel p-6 sm:p-8" data-testid={testId}>
          <div className="mb-6">
            <TenantBrand
              logoUrl={branding.data?.logoUrl} name={branding.data?.displayName} productName={branding.data?.productName} size="login"
              logoTestId={brandTestIds?.logo ?? "auth-brand-logo"} nameTestId={brandTestIds?.name ?? "auth-brand"}
            />
          </div>
          {children}
        </div>
        {footer}
      </main>
    </div>
  );
}

// "or" separator between provider buttons and the form.
export function OrDivider({ label }: { label: string }) {
  return (
    <div className="my-4 flex items-center gap-3 text-xs text-fg-dim" role="separator" aria-label={label} data-testid="auth-or">
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
      <span aria-hidden="true">{label}</span>
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
    </div>
  );
}
