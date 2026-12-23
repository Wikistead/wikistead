// Description of every entitlement lever, used to generate the plan reference docs.
// Keyed by `keyof Entitlements`, so an undocumented lever is a compile error, and
// `pnpm docs:check` fails if the generated Markdown drifts.

import type { Entitlements } from './index.js'

export type LeverUnit = 'boolean' | 'days' | 'bytes' | 'count' | 'rate' | 'enum'

export interface LeverDoc {
  title: string
  // 'cloud': no code in this repository enforces the lever. Defaults to 'all'.
  edition?: 'all' | 'cloud'
  // The lever exists but its feature is not usable end to end yet. The plan reference omits it.
  unshipped?: true
  // One line, copied verbatim into the docs.
  summary: string
  // The summary for the self-host reference (plan-contents.md), when `summary` describes hosted plans.
  selfHostSummary?: string
  enforcedAt: string
  // `enforcedAt` for the self-host reference, when `enforcedAt` mentions hosted billing.
  selfHostEnforcedAt?: string
  unit: LeverUnit
  // What happens on downgrade below the limit.
  downgrade: string
}

// One entry per Entitlements field. Their order is the order in the generated doc.
export const LEVER_CATALOG: Record<keyof Entitlements, LeverDoc> = {
  guestAccess: {
    title: 'Guest access',
    summary: 'Issuing anonymous share links for real-time collaboration. Free on every plan.',
    unit: 'boolean',
    enforcedAt: 'share-link issuance (already-issued links keep working after a downgrade; revoking a link still works as normal)',
    downgrade: 'issuance gated; previously issued links keep working',
  },
  maxSeats: {
    title: 'Member seats',
    // On Pro the cap is the Stripe subscription's seat quantity.
    summary: 'Billable members (seats). On Pro the cap is the number of seats the workspace has bought; Business has no seat cap.',
    selfHostSummary: 'Billable members (seats).',
    unit: 'count',
    // The seat is taken (and the 402 returned) on acceptance. Creating an invite returns only a warning.
    enforcedAt: 'invite acceptance (creating an invite only warns)',
    downgrade: 'over-cap blocks new invites and never removes anyone. Lowering the seat count, or moving to a plan with a lower cap (Business to Pro, Pro to Free), freezes the members above the new cap newest-first (administrators are spared); raising it, or upgrading again, restores them',
  },
  maxSpaces: {
    title: 'Spaces',
    summary: 'Number of spaces. Generous on purpose — not something plans are meant to limit.',
    unit: 'count',
    enforcedAt: 'POST /spaces (inert while unlimited)',
    downgrade: 'over-cap blocks new spaces; existing spaces are kept',
  },
  maxTemplates: {
    title: 'Page templates',
    summary: 'Reusable page templates a workspace may hold. Unlimited on all plans.',
    unit: 'count',
    enforcedAt: 'POST /templates (inert while unlimited)',
    downgrade: 'over-cap blocks new templates; existing templates are kept',
  },
  webhooks: {
    title: 'Outbound webhooks',
    summary: 'Event-notification webhooks. On for self-hosted installations; on hosted plans, Pro and up.',
    selfHostSummary: 'Event-notification webhooks.',
    unit: 'boolean',
    enforcedAt: 'POST /webhooks (creation)',
    downgrade: 'creation blocked; already-created hooks keep delivering',
  },
  historyRetentionDays: {
    title: 'History retention',
    summary: 'Page revision history a member can see and restore, in days.',
    unit: 'days',
    enforcedAt: 'revisions read (retention cutoff)',
    downgrade: 'older revisions are hidden and not restorable; nothing is deleted',
  },
  maxStorageBytes: {
    title: 'Storage',
    // Live page state and published Markdown are not counted here.
    summary: 'Total confirmed attachment + revision-body storage per workspace, in bytes. Each page keeps its latest 200 revisions.',
    unit: 'bytes',
    enforcedAt: 'when an upload is authorized (plus metered overage where configured)',
    selfHostEnforcedAt: 'when an upload is authorized',
    downgrade: 'new uploads freeze; existing attachments are kept',
  },
  branding: {
    title: 'Custom branding',
    summary: 'Workspace logo, white-labelled public pages, and the workspace theme (colour palette, font, corner radius, density). The accent colour and personal light/dark are available on every plan.',
    unit: 'boolean',
    enforcedAt: 'branding write (403) + strip on read',
    downgrade: 'reverts to the default look; the stored value survives for a re-upgrade',
  },
  apiAccess: {
    title: 'API access',
    summary: 'Issuance of API keys.',
    unit: 'boolean',
    enforcedAt: 'POST /api-keys + every API-key request (403)',
    downgrade: 'existing keys stop working (403) but are kept; they work again after a re-upgrade',
  },
  maxApiKeys: {
    title: 'API keys per workspace',
    summary: 'How many active (not revoked, not expired) API keys a workspace may hold at once.',
    unit: 'count',
    enforcedAt: 'POST /api-keys, under a per-workspace lock (403 api_key_limit)',
    downgrade: 'new keys are refused while over the cap; existing keys keep working, and revoking one frees its slot',
  },
  customDomain: {
    // Certificate issuance through Cloudflare for SaaS is not yet verified against the real API.
    unshipped: true,
    title: 'Custom domain',
    summary: 'A custom domain for the workspace, such as docs.acme.com.',
    unit: 'boolean',
    enforcedAt: 'custom-domain add/verify',
    downgrade: 'revoked on loss — the domain stops serving the workspace and is removed from routing',
  },
  scim: {
    edition: 'cloud',
    title: 'SCIM provisioning',
    summary: 'SCIM directory provisioning — tokens + endpoints.',
    unit: 'boolean',
    enforcedAt: 'SCIM token issuance + /scim/v2 endpoints',
    downgrade: 'gated',
  },
  aiFeatures: {
    title: 'AI assists',
    // Each workspace's admin configures its own provider key. There is no deployment-wide key.
    summary: 'AI features (summarize, ask the knowledge base, etc.). Also requires a configured AI provider (bring your own key) — this switch says whether the plan includes AI; the provider is configured per workspace. No hosted plan includes an AI usage allowance.',
    selfHostSummary: 'AI features (summarize, ask the knowledge base, etc.). They also need an AI provider, which each workspace configures with its own key.',
    unit: 'boolean',
    enforcedAt: 'the AI feature gate (must be both included in the plan and configured)',
    downgrade: 'gated; non-destructive (metered soft-cap blocks, keeps content)',
  },
  aiTokenAllowance: {
    // Hosted AI is BYOK only, so no call is billed to the platform yet and this cap never applies.
    unshipped: true,
    title: 'AI token allowance',
    summary: "Metered AI-token soft cap per billing window, protecting the platform's own liability on AI calls billed to the platform. A workspace using its own (BYOK) provider is still metered for visibility but is never capped by this number — that usage costs the workspace, not the platform.",
    unit: 'count',
    enforcedAt: 'each AI call billed to the platform (usage for the billing window is checked before a billable completion); a BYOK call is metered but never capped here',
    downgrade: 'new AI calls billed to the platform soft-cap when over the lower allowance; existing content/usage kept',
  },
  samlSso: {
    edition: 'cloud',
    title: 'SAML SSO',
    summary: 'Workspace SAML single sign-on — configuration + login.',
    unit: 'boolean',
    enforcedAt: 'workspace SAML config + /auth/saml',
    downgrade: 'gated (SAML sign-in is available only while the plan includes it)',
  },
  managedEmail: {
    title: 'Managed email sender',
    summary: 'Notification email is sent through the managed provider instead of self-hosted SMTP.',
    unit: 'boolean',
    enforcedAt: 'whenever an email is sent (immediate sends and queued deliveries)',
    downgrade: 'sending falls back to the self-hosted default (SMTP, or nothing if none is configured); the feature itself is never gated',
  },
  auditLog: {
    edition: 'cloud',
    title: 'Compliance audit log',
    summary: 'Durable, tamper-evident audit log of permission and compliance operations.',
    unit: 'boolean',
    enforcedAt: 'when an auditable operation is recorded (skipped when disabled)',
    downgrade: 'gated (no audit ledger is written without it)',
  },
  accessTransparency: {
    edition: 'cloud',
    title: 'Access Transparency',
    summary: 'Discloses operator break-glass accesses to the workspace — a tamper-evident, per-workspace view of the sealed operator log.',
    unit: 'boolean',
    enforcedAt: 'the admin Transparency screen and its API (GET /admin/transparency + /verify)',
    downgrade: 'gated; rows retained and hidden',
  },
  analytics: {
    edition: 'cloud',
    title: 'Page analytics (who-viewed)',
    summary: 'Per-viewer page analytics: members named in a roster, guests/anonymous aggregated.',
    unit: 'boolean',
    enforcedAt: 'when views are collected, and at the dashboard (collection itself is gated — no history accrues for plans without it)',
    downgrade: 'gated; collection stops, retained rows follow the retention/erasure policy',
  },
  maxInstalledExtensions: {
    // The admin screen and extension frame are not yet tested end to end in a browser.
    unshipped: true,
    title: 'Installed extensions',
    summary: 'How many extensions a workspace admin may install from an uploaded package. Bundled extensions (such as Mermaid diagrams) never count, and each can be switched off.',
    unit: 'count',
    enforcedAt: 'extension install (a new install over the number is refused)',
    downgrade: 'installed extensions keep running; new installs are refused until the count is under the limit',
  },
  maxExtensionPackageBytes: {
    unshipped: true,
    title: 'Extension package size',
    summary: 'The largest extension package an admin may upload. On self-hosted installations the operator sets it (5 MB by default).',
    unit: 'bytes',
    enforcedAt: 'extension install and update',
    downgrade: 'installed extensions keep running; a larger package cannot be uploaded',
  },
  mcpWrite: {
    title: 'MCP write tools',
    summary: 'Whether the workspace may use MCP write tools (create, edit, publish, rename, move, trash, restore a version, comment, upload files, create a space — via the connector). Read tools are on every plan; only writing is gated. Permissions still apply to each page.',
    unit: 'boolean',
    enforcedAt: 'MCP write-tool calls (checked together with the token write scope)',
    downgrade: 'write tools gated; read tools + previously-created pages keep working',
  },
  spaceEditLink: {
    title: 'Space edit share-links',
    summary: 'Whether the workspace may issue a space-wide edit share-link (an anonymous collaborative wiki). Hosted paid tiers only; self-host unlimited. Permissions still apply to every page the link reaches.',
    selfHostSummary: 'Whether the workspace may issue a space-wide edit share-link (an anonymous collaborative wiki). Permissions still apply to every page the link reaches.',
    unit: 'boolean',
    enforcedAt: 'share-link issuance (space-wide edit links); existing links unaffected',
    downgrade: 'issuance gated; already-issued links keep working',
  },
  customRoles: {
    title: 'Custom roles',
    summary: 'Whether the workspace may define and assign custom roles — named bundles of capabilities (view/comment/edit/publish/delete/share/settings/moderate). Built-in roles are free on every plan; a custom role only chooses which of the same permissions to grant.',
    unit: 'boolean',
    enforcedAt: 'role define/edit/delete and assignment (workspace-admin routes)',
    downgrade: 'defining/assigning gated; permissions already granted through a role keep working',
  },
  apiRateLimit: {
    title: 'API rate limit',
    summary: 'API request rate per window — perKey (fairness between keys, or between one person\'s connected apps) and perTenant (ceiling across all keys and connected apps); whichever is stricter applies. Calls from connected apps (MCP over OAuth) count the same way as API-key calls.',
    unit: 'rate',
    enforcedAt: 'per-request API-key limiter and the MCP endpoint (OAuth connected apps)',
    downgrade: 'resolved per request; a lower limit takes effect immediately (429 + Retry-After)',
  },
}
