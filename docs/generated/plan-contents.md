<!--
  AUTO-GENERATED — DO NOT EDIT BY HAND.
  Source: packages/entitlements/src/catalog.ts (LEVER_CATALOG).
  Regenerate: pnpm docs:gen · Verify (CI): pnpm docs:check
  Reference for the features and limits each plan includes.
-->

# What each plan includes

Each row is one feature or limit a plan can include. A self-hosted installation has every
feature it ships enabled or unlimited. A feature whose self-host value is "Not included" is not
available there: unlimited is a ceiling on a limit, never a grant of a feature the installation
does not ship.
The values for each hosted plan are published separately.

| Feature | Edition | What it controls | Self-host | Enforced at |
|---|---|---|---|---|
| **Guest access** (`guestAccess`) | All | Issuing anonymous share links for real-time collaboration. Free on every plan. | Enabled | share-link issuance (already-issued links keep working after a downgrade; revoking a link still works as normal) |
| **Member seats** (`maxSeats`) | All | Billable members (seats). | Unlimited | invite acceptance (creating an invite only warns) |
| **Spaces** (`maxSpaces`) | All | Number of spaces. Generous on purpose — not something plans are meant to limit. | Unlimited | POST /spaces (inert while unlimited) |
| **Page templates** (`maxTemplates`) | All | Reusable page templates a workspace may hold. Unlimited on all plans. | Unlimited | POST /templates (inert while unlimited) |
| **Outbound webhooks** (`webhooks`) | All | Event-notification webhooks. | Enabled | POST /webhooks (creation) |
| **History retention** (`historyRetentionDays`) | All | Page revision history a member can see and restore, in days. | Unlimited | revisions read (retention cutoff) |
| **Storage** (`maxStorageBytes`) | All | Total confirmed attachment + revision-body storage per workspace, in bytes. Each page keeps its latest 200 revisions. | Unlimited | when an upload is authorized |
| **Custom branding** (`branding`) | All | Workspace logo, white-labelled public pages, and the workspace theme (colour palette, font, corner radius, density). The accent colour and personal light/dark are available on every plan. | Enabled | branding write (403) + strip on read |
| **API access** (`apiAccess`) | All | Issuance of API keys. | Enabled | POST /api-keys + every API-key request (403) |
| **API keys per workspace** (`maxApiKeys`) | All | How many active (not revoked, not expired) API keys a workspace may hold at once. | Unlimited | POST /api-keys, under a per-workspace lock (403 api_key_limit) |
| **SCIM provisioning** (`scim`) | Cloud | SCIM directory provisioning — tokens + endpoints. | Not included | SCIM token issuance + /scim/v2 endpoints |
| **AI assists** (`aiFeatures`) | All | AI features (summarize, ask the knowledge base, etc.). They also need an AI provider, which each workspace configures with its own key. | Enabled | the AI feature gate (must be both included in the plan and configured) |
| **SAML SSO** (`samlSso`) | Cloud | Workspace SAML single sign-on — configuration + login. | Not included | workspace SAML config + /auth/saml |
| **Managed email sender** (`managedEmail`) | All | Notification email is sent through the managed provider instead of self-hosted SMTP. | Enabled | whenever an email is sent (immediate sends and queued deliveries) |
| **Compliance audit log** (`auditLog`) | Cloud | Durable, tamper-evident audit log of permission and compliance operations. | Not included | when an auditable operation is recorded (skipped when disabled) |
| **Access Transparency** (`accessTransparency`) | Cloud | Discloses operator break-glass accesses to the workspace — a tamper-evident, per-workspace view of the sealed operator log. | Not included | the admin Transparency screen and its API (GET /admin/transparency + /verify) |
| **Page analytics (who-viewed)** (`analytics`) | Cloud | Per-viewer page analytics: members named in a roster, guests/anonymous aggregated. | Not included | when views are collected, and at the dashboard (collection itself is gated — no history accrues for plans without it) |
| **MCP write tools** (`mcpWrite`) | All | Whether the workspace may use MCP write tools (create, edit, publish, rename, move, trash, restore a version, comment, upload files, create a space — via the connector). Read tools are on every plan; only writing is gated. Permissions still apply to each page. | Enabled | MCP write-tool calls (checked together with the token write scope) |
| **Space edit share-links** (`spaceEditLink`) | All | Whether the workspace may issue a space-wide edit share-link (an anonymous collaborative wiki). Permissions still apply to every page the link reaches. | Enabled | share-link issuance (space-wide edit links); existing links unaffected |
| **Custom roles** (`customRoles`) | All | Whether the workspace may define and assign custom roles — named bundles of capabilities (view/comment/edit/publish/delete/share/settings/moderate). Built-in roles are free on every plan; a custom role only chooses which of the same permissions to grant. | Enabled | role define/edit/delete and assignment (workspace-admin routes) |
| **API rate limit** (`apiRateLimit`) | All | API request rate per window — perKey (fairness between keys, or between one person's connected apps) and perTenant (ceiling across all keys and connected apps); whichever is stricter applies. Calls from connected apps (MCP over OAuth) count the same way as API-key calls. | perKey unlimited, perTenant unlimited | per-request API-key limiter and the MCP endpoint (OAuth connected apps) |
