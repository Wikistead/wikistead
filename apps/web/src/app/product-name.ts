// Product naming. A tenant's display name takes precedence over the deployment name, and the literal is
// used until /branding has loaded. Shared hooks keep the header, sign-in card and toasts consistent.
import { useEffect } from "react";
import { useBranding } from "../data/queries";

export const FALLBACK_PRODUCT_NAME = "Wikistead";

/**
 * The product documentation site. Unlike the product name it does not vary by deployment: a
 * self-hosted instance with a custom name still links to the upstream docs.
 */
export const DOCS_ORIGIN = "https://docs.wikistead.com";

/** The product site, linked from the free plan's "Powered by" badge on web-published pages. */
export const PRODUCT_SITE_URL = "https://wikistead.com/";

/** The page an operator wants when they have just stood the server up and have no spaces yet. */
export const SELF_HOSTING_GUIDE = `${DOCS_ORIGIN}/getting-started/self-hosting/`;

/** Recovery steps for when an admin might lose the last working sign-in method. */
export const SIGN_IN_RECOVERY_GUIDE = `${DOCS_ORIGIN}/admin/sign-in-methods/#recovery`;

/**
 * The release notes index ("What's new" in the account menu). The docs site ships English and Japanese
 * only, so Japanese users get the ja tree and every other language the English one.
 */
export function releaseNotesUrl(lang: string | undefined): string {
  return lang === "ja" ? `${DOCS_ORIGIN}/ja/releases/` : `${DOCS_ORIGIN}/releases/`;
}

/** The deployment's product name (`useBrandName` gives the tenant's display name). */
export function useProductName(): string {
  return useBranding().data?.productName || FALLBACK_PRODUCT_NAME;
}

/** What this workspace is called: the tenant's display name if it has one, else the product name. */
export function useBrandName(): string {
  const b = useBranding().data;
  return b?.displayName || b?.productName || FALLBACK_PRODUCT_NAME;
}

/**
 * Sets the browser tab title. `index.html` is served before the tenant is known, so its `<title>`
 * is only a static fallback.
 */
export function useDocumentTitle(): void {
  const name = useBrandName();
  useEffect(() => {
    if (name) document.title = name;
  }, [name]);
}

/** Sales contact for the Business plan, shown only on the managed billing screen. */
export const SALES_CONTACT_EMAIL = "support@wikistead.com";
