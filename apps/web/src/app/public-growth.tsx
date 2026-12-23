// Footer actions on web-published pages:
// - "Powered by <product>": free-plan attribution, hidden for white-labelled workspaces.
// - "Copy to my workspace": a plain link. The destination's /copy-public screen performs the copy, and
//   the server re-checks that the source is public.
import { useTranslation } from "react-i18next";
import { CopyPlus } from "lucide-react";
import { useBranding } from "../data/queries";
import { FALLBACK_PRODUCT_NAME, PRODUCT_SITE_URL } from "./product-name";

/** What the public page JSON says about copying (GET /public/pages/:id → `copy`). */
export interface PublicCopyInfo { enabled: boolean; accountSignInUrl: string | null }

/** The path on the destination workspace that copies the given source page. */
export function copyPublicPath(sourceAddress: string): string {
  return `/copy-public?source=${encodeURIComponent(sourceAddress)}`;
}

/**
 * The copy button's target: the account issuer's sign-in with the copy path as `next` when there is
 * one, otherwise the copy path on this host (which asks the user to sign in first).
 */
export function copyStartHref(info: PublicCopyInfo, origin: string, pageId: string): string {
  const path = copyPublicPath(`${origin}/pub/${pageId}`);
  return info.accountSignInUrl ? `${info.accountSignInUrl}?next=${encodeURIComponent(path)}` : path;
}

export function PoweredByBadge() {
  const { t } = useTranslation();
  const b = useBranding().data;
  if (!b || b.whitelabel) return null;
  const product = b.productName || FALLBACK_PRODUCT_NAME;
  return (
    <a
      href={PRODUCT_SITE_URL}
      target="_blank"
      rel="noopener"
      data-testid="powered-by"
      className="inline-flex h-6 flex-none items-center rounded-full border border-border px-2 text-[length:var(--text-xs)] text-fg-dim no-underline transition-colors duration-[120ms] hover:border-[color-mix(in_srgb,var(--border)_60%,var(--fg))] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
    >
      {t("publicReader.poweredBy", { product })}
      <span className="sr-only">{` (${t("publicReader.opensInNewTab")})`}</span>
    </a>
  );
}

export function PublicCopyButton({ pageId, info }: { pageId: string; info: PublicCopyInfo | undefined }) {
  const { t } = useTranslation();
  if (!info?.enabled) return null;
  return (
    <a
      href={copyStartHref(info, window.location.origin, pageId)}
      data-testid="public-copy"
      data-tip={t("publicReader.copyHint")}
      className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-[var(--button-bg)] px-[9px] text-xs text-foreground no-underline shadow-sm transition-colors duration-[120ms] hover:bg-[var(--button-bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
    >
      <CopyPlus size={14} aria-hidden />
      <span>{t("publicReader.copy")}</span>
    </a>
  );
}
