// The deployment's product name, for self-hosted installs. A tenant's display name still takes
// precedence, and this is only the fallback.
export const DEFAULT_PRODUCT_NAME = 'Wikistead'

/** The deployment's product name. Blank or unset env → the default, never an empty string. */
export function productName(): string {
  return (process.env.WKS_BRAND_NAME ?? '').trim() || DEFAULT_PRODUCT_NAME
}
