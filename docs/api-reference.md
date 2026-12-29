# REST API reference

Wikistead exposes its member API over REST. The machine-readable specification lives at
[`docs/api/openapi.yaml`](api/openapi.yaml); this page covers the conventions the spec assumes.
(For LLM/agent integration, the MCP connector is usually the better
surface — it carries tools, OAuth consent, and a syntax reference; the REST API is the raw substrate.)

## Addressing a tenant

Every tenant is addressed by HOST — `https://<tenant-host>/api/v1/...`. There is no tenant id in any path;
the Host header selects the tenant (custom domains work the same way). A request to an unknown host is a
404.

A workspace with a verified custom domain answers on that host and on the address it was created with, and
announces one of them as canonical: `GET /auth/me` (signed in) and `GET /auth/login-options` (public, read by
the sign-in screen) both carry `canonicalOrigin` — the custom domain's origin, or `null` when there is none.
The web app uses it to move a browser to the canonical host; a client that builds links for people should use
it too.

## Authentication

Create an API key in the app (Admin → API keys), then send it as a Bearer token:

```
curl -H "Authorization: Bearer wks_..." "https://team.example.com/api/v1/search?q=roadmap"
```

- **API keys speak `/api/v1` only.** The same routes also answer without the version (`/api/search`), but that is the
  web app's own surface, which ships in lockstep with the server and carries no stability promise. A request that
  sends a `wks_` key to an unversioned path is refused before the key is looked up, with
  `401 application/problem+json` and `code: "api_version_required"`; the body's `versionedPath` member names the
  `/api/v1` path to use instead. Browser sessions (the cookie) work on both spellings. `/mcp` is its own protocol
  surface and takes keys at its own path (see below).

- Keys are per-member: the API acts AS the member who created the key, with exactly their permissions.
- A key looks like `wks_<8 characters>_<32 characters>`. The secret is shown once, when the key is created
  (`POST /api-keys`), and only a hash is kept. A key of any other shape (an old `wk_` or `kb_` spelling in
  an older note) is not a Wikistead key.
- Keys carry a scope: `read` (GET/HEAD only — a mutating request is refused with `403`) or `write`. A tenant admin
  can cap the maximum scope members may issue (`scope_capped`) and the longest lifetime a key may have
  (`expiry_capped`); `expiresInDays` on creation sets the lifetime.

### API keys and the plan

- **How many keys a workspace may hold is a plan limit.** On the Wikistead Cloud Free plan a workspace holds one
  active API key at a time (a revoked or expired key does not count): a second `POST /api-keys` answers
  `403` with `code: "api_key_limit"` and `upgrade: true`, and revoking the existing key frees the slot.
  Pro and Business have no key limit, and neither does a self-hosted workspace. A plan without API access
  at all answers `403` with `code: "api_not_entitled"`. The workspace can also limit who may issue keys
  (`403 api_key_issue`).
- **Keys stop working when the plan loses API access.** A request with an existing key answers `403` while the
  workspace is on a plan without it; the keys are kept and work again after an upgrade.
- **`/admin/*` is outside the stable contract.**
- **Keys are rate-limited**, per key and per workspace, at limits the plan sets (Free 60 and 120, Pro and Team
  600 and 3,000 requests per window; a self-hosted workspace has none; the window is 60 seconds unless
  `API_RATE_LIMIT_WINDOW_S` says otherwise). Over the limit the answer is `429` with `code: "rate_limited"`
  and `Retry-After`; back off and retry.

- Browser sessions use a cookie (BFF) instead; this document describes the API-key surface. Share-link
  guests use short-lived app-signed tokens and can reach only the guest-enabled subset — API keys are the
  supported integration path.
- A token issued by your identity provider is not a credential for the API or for real-time editing. It is refused with
  the same `401` as any other unknown token. Create an API key instead.
- The session cookie's `Secure` attribute follows the request's actual protocol (including
  `X-Forwarded-Proto` behind a reverse proxy), not a build-time flag — so it is correctly absent on a
  self-hosted deployment that intentionally runs without TLS (`ingress.tls.enabled: false` in the Helm
  chart), and the browser can still send the cookie back on that deployment's own plain-HTTP connections.
- A guest token expires in minutes, and a guest client renews it against the link it came from rather
  than asking the visitor to open the link again. A renewal is refused the moment the link is revoked or
  expires, and a single visit may keep renewing for at most twelve hours; after that the visitor meets
  the link again, which for a password-protected link means the password. Renewal is part of the
  anonymous surface below, not of the API-key one.
- The id of a share link is a credential: whoever has it can open the link. Handle the `id` values the
  share-link routes return as secrets. The server's own request log leaves them out, along with query strings.
- `POST /share-links` takes the expiry either as `expiresInSeconds` or as an absolute `expiresAt` (ISO 8601; it wins
  when both are sent). Either must be in the future and at most 365 days away; anything else is a `400` with
  `share_expiry_past`, `share_expiry_too_far` or `share_expiry_invalid`, and the request is refused rather than
  shortened. Omit both for a link that never expires.
- A live editing session does not outlive the access it was opened with. Revoking a share link closes
  every session on that link at once, on every page it reaches (a folder link's pages, a space link's
  pages); a link's expiry closes its sessions at the expiry instant. Any other change of access — a member
  removed from a space or the workspace, a page made private or moved to another space, edit reduced to
  view — is picked up by a periodic re-check (every 45 seconds by default, `COLLAB_REAUTH_INTERVAL_MS`):
  a session that lost access is closed, and one that lost only edit continues read-only. The token's own
  lifetime is not what ends an open session.
- Some routes exist in two addressings. Attachment presign is `POST /spaces/{spaceId}/pages/{pageId}/attachments/presign`
  for a caller who knows the space and `POST /pages/{pageId}/attachments/presign` for one who does not — an
  edit-link guest holding a single page is never told which space the page sits in. Both run the same
  check: `edit` on the page. A view-link guest is refused on either.
- CORS allows only same-origin browser requests (the tenant's own host, either scheme) — a page on a
  different site cannot call this API from JS in a visitor's browser. A non-browser caller (`curl`,
  server-to-server) is unaffected; CORS is a browser-enforced policy, not a server-side auth boundary.

## Versioning, verbs and deprecation

- **Version in the URL.** The documented surface is `https://<tenant-host>/api/v1/...`. Within v1 only additive
  changes are made: new routes, new optional parameters, new response members, new `code` values. Clients must ignore
  members they do not know. Removing or changing anything needs a v2 path. The API version is independent of the
  product's semver.
- **Deprecation.** A path or verb that is going away keeps working for a window of six months or two minor releases,
  whichever is longer, and every response from it carries `Deprecation` (RFC 9745, the date it was announced as
  `@<unix seconds>`) and `Sunset` (RFC 8594), plus `Link: <successor>; rel="successor-version"` when the path moved.
- **`PATCH` updates part of a resource** with JSON Merge Patch semantics (RFC 7396): a member you leave out is
  unchanged, `null` clears it. It accepts `application/json` and `application/merge-patch+json`.
  `PATCH /pages/{pageId}/move` follows it too: leave out `parentId` and the parent stays, send `parentId: null`
  for the top level; leave out `afterId` and the position stays (while the sibling group is unchanged), send
  `afterId: null` for the first position. A `spaceId` with no `parentId` lands the page at that space's top level.
  Moving within a space needs edit on the page, except that a move which would give someone access to the page
  that they did not have before (the new parent's direct grants are inherited by the moved page, including its
  creator's full access) needs full access (`manage`) on the page — the same as a move into or out of a private
  page. Without it the answer is `403`, like any other move you may not make.
- **`PUT` replaces the whole representation** at a known URL and is idempotent. A route whose body members are all
  optional is a `PATCH`: `/admin/revision-retention`, `/admin/roles/tenant-defaults` and
  `/pages/{pageId}/comment-audience` were `PUT` and are `PATCH` now; `PUT` on them still works, with the deprecation
  headers.
- **Admin-only writes live under `/admin/*`** (outside the stable contract, like the rest of `/admin`). The
  `/tenant/*` spellings are retired: `/tenant/branding` and `/tenant/branding/logo` are `/admin/branding` and
  `/admin/branding/logo`, `/tenant/abuse-filter` is `/admin/abuse-filter`, `/tenant/guest-limits` is
  `/admin/guest-limits`, and `PUT /embed/providers` is `PUT /admin/embed-providers` (the public read stays at
  `GET /embed/providers`). The old paths remain as deprecated aliases that run the same handlers.
  `/tenant/removal` and `/tenant/removal-notice` are session-only workspace-removal routes and have not moved.
- **MCP** is versioned by its own protocol revision (negotiated in `initialize`), not by `/api/v1`; `/mcp` accepts
  a `wks_` key or an OAuth token at that path.

## Authorization semantics (what 404 vs 403 means)

- **404** — the resource is absent OR you may not view it. These are deliberately indistinguishable
  (existence hiding): probing ids reveals nothing.
- **403** — you can see the resource but lack the capability for this action (e.g. editing with a
  read grant), or your key's scope refuses the method.
- **422** — the content was rejected by the tenant's moderation/abuse filter (publish boundary).
- Every list endpoint is server-side filtered to what you may view; counts never include hidden items.
- A pagination `cursor` (`nextCursor`) is opaque and must be handed back verbatim, never decoded or
  constructed by a client. See [Pagination](#pagination).
- A space's roster (`GET /spaces/{id}/access`) lists only the grants made on that space. Workspace admins
  have full access to every space except personal spaces without being on it. `GET /spaces/{id}/workspace-admins`
  lists them as `{ "admins": [{ "grantee", "groupName"?, "displayName"?, "self"? }] }` (`self` marks the
  caller). It uses the roster's permission check, so it answers callers that can already read the roster,
  and it returns an empty list for a personal space. The access is removed by changing the person's role
  in the workspace, not on the space.

## Pagination

Every list endpoint pages the same way:

- **Request:** `?limit=<n>&cursor=<token>`. `limit` has a default and a maximum per route; a value above the
  maximum is clamped, not refused. There is no `first`, `before` or offset parameter.
- **Response:** an object (never a bare array) with the items under a named key and `"nextCursor": string | null`.
  `null` means there is nothing more. Paging state is never carried in a header.
- **Opaque:** a cursor is AES-256-GCM ciphertext. It reveals no row id, timestamp or position, so it cannot
  be used to confirm that an item you cannot view exists, and a client cannot construct or edit one.
- **Bound:** a cursor is authenticated against the workspace and the list that issued it. A cursor that is
  malformed, altered, issued by another workspace, or issued by a different list is refused:

  ```
  400 application/problem+json
  { "type": "...#invalid_cursor", "status": 400, "code": "invalid_cursor", ... }
  ```

  Start again without `cursor`. The one exception is `GET /search`, whose cursor is bound to the query: a
  cursor that does not match restarts the scan from the top instead of failing.
- **A short page is not the end:** a page can be shorter than `limit` (rows you may not view are removed
  after the page is cut); keep following `nextCursor` until it is `null`.

| Endpoint | Items under | Notes |
| --- | --- | --- |
| `GET /spaces` | `spaces` | `q`, `order` are bound into the cursor |
| `GET /spaces/{id}/pages` | `pages` | `limit` caps the member first paint (was `first`); guests follow `nextCursor` |
| `GET /spaces/{id}/pages/branch` | `pages` | also `parent`; `paint` and `path` hand out the same tokens |
| `GET /spaces/{id}/pages-overview` | `items` | needs manage on the space (else `404`); pages you may not view are left out |
| `GET /pages/{id}/comments` | `threads` | `cursor` replaces `before`; also `hasMore` |
| `GET /pages/{id}/revisions` | `revisions` | |
| `GET /pages/{id}/share-links`, `GET /spaces/{id}/share-links` | `links` | |
| `GET /members`, `GET /members/invites` | `members`, `invites` | |
| `GET /webhooks` | `webhooks` | |
| `GET /feed`, `GET /spaces/{id}/patrol`, `GET /notifications`, `GET /review-queue` | `items` | were bare arrays with `before`; `nextCursor` is set when a page comes back full |
| `GET /search` | `results` | see below |
| `GET /pages/{id}/assignable-roles`, `GET /spaces/{id}/assignable-roles` | `custom` | |
| `GET /public/pages`, `GET /public/spaces/{id}/pages/branch` | `items`, `pages` | |
| `GET /spaces/{id}/access`, `GET /pages/{id}/access`, `GET /pages/{id}/restrict`, `GET /spaces/{id}/groups` | `grants`, `restrictions`, `groups` | |

`GET /search` answers `{ "results": [...], "nextCursor": string | null }`. The two headers it used to carry
(`X-Search-Cursor`, `X-Search-Has-More`) are repeated for one deprecation window and marked with
`Deprecation: @1796860800` (RFC 9745) and `Sunset: Thu, 10 Jun 2027 00:00:00 GMT` (RFC 8594). Read
`nextCursor` from the body; the headers are removed after the Sunset date.

When the deployment runs a page embedder (`EMBEDDINGS_URL`, see the self-hosting guide), member `GET /search`
blends keyword and meaning matches; when it does not, or the embedder does not answer within 200 ms, the same
request falls back to keyword matching alone. The response shape is the same either way. Guest and public
search stay keyword-only.

Pages related by meaning are read from `GET /pages/{id}/similar` (members, and share-link guests within the
link's reach) and `GET /public/pages/{id}/related` (the anonymous reader, only the space's published public
pages). Both answer `{ "pages": [{ "id", "title", "icon"? }] }`, at most 8 rows, never a score or a total, and
`Cache-Control: private, no-store`. Only published pages appear, every row is re-checked for the caller, and
pages the current one already links to are left out. Without an embedder both answer an empty list. A share-link guest and an anonymous
reader are each limited per client address (`SIMILAR_RL_IP_MAX`, default 60 a minute; over it, `429` with
`Retry-After`); if the limiter itself cannot be reached they get `503` rather than an unlimited answer.
Members are not limited here.

`placeholderCursor` (tree placeholders) is not list paging but a continuation token for a walk with a work
budget; it keeps its name and is opaque in the same way.

## Naming

Every JSON member name and every query parameter name is camelCase: `createdAt`, `displayName`,
`hasPassword`, `eventFilter`, `failureCount`, `baseUrl`. Error `code` values (`code_locked`) and webhook
event types are values, not member names, and keep their spelling. User data (frontmatter keys, custom
fields) is passed through untouched. The OAuth endpoints that MCP clients use (`/mcp/oauth/*` and the
`/.well-known/oauth-*` documents) follow RFC 6749 / 7591 / 8414 and keep those RFCs' snake_case names.

Responses switched outright to camelCase. Request bodies still accept the one snake_case input spelling that
existed before (`base_url` on `PUT /admin/ai-provider`) for one deprecation window: using it answers with
`Deprecation: @1796860800` (RFC 9745) and `Sunset: Thu, 10 Jun 2027 00:00:00 GMT` (RFC 8594). When both
spellings are sent, the camelCase one wins.

## Content model

Pages are CommonMark/GFM Markdown (plus `:::` directives — see the MCP syntax reference for the exact
macro notation). `GET /pages/:id/published` returns the last published state; drafts are collaborative
CRDT state and are not directly writable over REST (use the app or the MCP `edit_body` tool). Publishing
(`POST /pages/:id/publish`) snapshots a revision.

A page's optional emoji icon is the `icon:` field of its leading YAML frontmatter, so it lives in the
Markdown like everything else. Publishing projects it for listings: page objects (the tree, `GET
/pages/:id`) carry `icon` (a string, or `null`), and search hits, backlinks, breadcrumb ancestors and
`GET /pages/:id/excerpt` include `icon` only when the page has one. Only a single emoji is projected;
any other value of `icon:` is ignored. To change it, edit the frontmatter and publish.

A mention of a member in the body is an ordinary link, `[@Name](/members/<memberId>)`, where `memberId` is
the opaque id `GET /pages/:id/mentionable` returns (never a sub). Publishing notifies the members who are
newly mentioned since the previous published version, if they can view the page, at most once per page per
person per 24 hours. Up to 50 people are notified per publish and 200 per author per hour; the publish
response's `mentionsNotNotified` counts the people a limit left out (`0` when none). The MCP `publish_page`
tool notifies the same way; importing pages and restoring a revision never notify.
`GET /members/card/:memberId` returns a member's `displayName` and `hasAvatar` (404 unless the id is a
live member of this workspace), and `POST /members/status` answers which of a list of ids are live
members and, given `pageId`, which of them can view that page.

## Errors

Errors are RFC 9457 problem details, sent as `Content-Type: application/problem+json`:

```json
{
  "type": "https://docs.wikistead.com/reference/errors/#seat_floor",
  "title": "Seat floor",
  "status": 409,
  "detail": "This workspace cannot go below 3 seats.",
  "code": "seat_floor",
  "error": "This workspace cannot go below 3 seats."
}
```

Branch on `status` and `code`, never on the text. `code` is a stable snake_case key; a refusal with no
more specific key carries the default for its status (`bad_request`, `forbidden`, `not_found`, ...).
`error` repeats `detail` for callers written before problem details; it is deprecated and is never a
code. Some answers carry extra machine-readable members (e.g. entitlement denials include `upgrade: true`).
A `403` names what was refused. `forbidden` is the plain "you may not do this"; the specific codes are
`admin_required` (workspace admins only), `manage_required`, `moderate_required`, `comment_required`,
`edit_required`, `billing_manager_required`, `author_only` and `author_or_admin_required` (comments),
`cross_origin_refused` (a state-changing browser request from another origin), `guest_scope` (a share-link
token used outside the space or page it was issued for), `members_only` (a route a guest token cannot reach),
`ai_not_entitled` and `ai_disabled` (the plan lacks AI / the workspace turned it off), `embed_not_available`,
`api_key_read_only` (a read-scope key on a write), `api_not_entitled` (the plan has no API access) and
`invalid_credentials` (the current password was wrong), and `page_creation_policy` (the space lets only its
managers create pages). Other refusals that name their cause: `402 storage_quota` (an upload over the
workspace's storage), `402 webhooks_not_entitled`, `400 webhook_url_invalid` / `webhook_url_not_https`,
`413 image_too_large` / `400 unsupported_image` (an avatar over 512 KB or not PNG, JPEG, WebP or GIF),
`402 ai_allowance_reached` and `503 ai_not_configured` (AI routes),
`503 search_unavailable` with `Retry-After` (search, similar pages and AI answers while the search engine is down; never an empty result), `503 server_busy` with `Retry-After` (any route that finds no free database connection for five seconds); a failure mid-stream on an AI stream sends
`{ "error": ..., "code": "ai_provider_upstream_error" }` as its event. The AI provider settings
(`PUT /admin/ai-provider`) refuse with `model_required`, `model_invalid`, `invalid_provider`,
`custom_endpoint_disabled`, `base_url_required`, `base_url_invalid`, `base_url_not_allowed`,
`api_key_required`, `api_key_invalid`, `api_key_null` and `api_key_too_long`. A refusal that hides whether something exists is
always a `404` with `code: "not_found"` — never one code for "absent" and another for "not yours". An unknown route
and an error thrown inside a handler use the same shape. 5xx are safe to retry with backoff; 4xx are not.
A deployment that sets `SENTRY_DSN` also reports each 5xx (never a 4xx) to its error tracker, with the route template and an opaque workspace id but none of the request's body, headers, cookies or query string; the response itself is unchanged.

Every `429` is a problem body whose `code` names the limit that tripped (`rate_limited`, `search_rate`,
`invite_rate_limited`, `factor_locked`, ...) and always carries `Retry-After` in whole seconds. No
`RateLimit-*` or `X-RateLimit-*` headers are sent. `/mcp` answers `429` the same way, for API keys and for
connected apps: an app has its own allowance per person, and all calls share the workspace's. The OAuth endpoints under `/mcp/oauth/*`, the MCP
transport, SCIM and the Stripe receiver keep their own protocol-defined error bodies.

Password sign-in (`POST /auth/local/login`) never locks an address. A source address that keeps failing
for one email address — or for many — is answered `429 { "code": "rate_limited" }` before the password is
checked, with a `Retry-After` that starts at 30 seconds and doubles per further failure up to an hour;
only that source is held up, and the owner signing in from elsewhere is not. After 100 consecutive
failures for one address from all sources together, a source that has never signed in with it gets the
ordinary `401` even for the right password, until a sign-in from a source that has, or a password reset.
None of these answers depends on whether the address has an account. The numbers are the
`LOCAL_LOGIN_*` variables in the environment reference.

A link a route builds — `POST /members/{sub}/password-setup`'s `setupUrl` — is always addressed at the
deployment's own declared public address (a verified custom domain, else `WKS_PUBLIC_BASE_URL`), never
at the Host header the request arrived on. On a deployment with neither configured, that route refuses
with `400 { code: "deployment_has_no_address" }` instead of building a link at an address nobody
declared.

`PATCH /admin/revision-retention` refuses a value with `400` and says which rule refused it: `code` is
`not_integer` (not a positive whole number), `no_days_axis` (the plan has no day-based retention) or
`above_ceiling` (larger than the plan allows; the answer carries that `ceiling`), and `field` names
`days` or `maxVersions`. `error` keeps its English sentence for existing callers.

`POST /members/invites` and `POST /members/invites/{id}/reissue` with `email: true` (the two calls that send an invitation email) share an
hourly budget per administrator and per workspace (defaults 30 and 100, `INVITE_MAIL_ACTOR_MAX` and `INVITE_MAIL_TENANT_MAX`). A spent budget answers
`429 { "code": "invite_rate_limited" }` with `Retry-After`, before anything is written — a resend does not replace the link and then fail. A call that
sends no email (an invitation without an address, a resend without `email: true`) is not counted.

An invitation carries an address (optional) and a role — not a sign-in method. The invited person picks
one of the workspace's sign-in methods when they accept, from whatever is enabled at that moment. So
`POST /members/invites` refuses with `400 { "code": "no_way_in" }` when no method could take the
invitation: password sign-in off (or no address to use as the sign-in name) and no identity provider
available. An invitation sent to an address is accepted only by an account with that address; any
other account is refused at sign-in and the invitation stays usable. An invitation without an address
is accepted by whoever holds the link.

Holding the link does not prove the address: an administrator can copy it and an invitee can forward
it. So "an account with that address" means a proven one, on every way in:

- **Identity provider (OIDC and SAML).** The provider must vouch for the address: an OIDC ID token must
  say `email_verified: true`, and a missing claim counts as not verified (OpenID Connect makes the claim
  optional). A SAML assertion has no such attribute. A connection whose provider releases only verified
  addresses can be marked with `trustEmail: true` (`POST`/`PATCH /admin/connections`,
  `PLATFORM_OIDC_TRUST_EMAIL` for the platform connection; all off by default). The
  setting fills in a missing assertion only, so a provider that says `false` is believed, and it counts
  for invitations only, never for domain auto-enrolment. The right account without that assertion is
  refused with `/login?error=invite_email_unverified` (a different account gets `invite_email_mismatch`).
  `GET /auth/invite-doors` does not offer a SAML connection for an invitation sent to an address unless
  that connection trusts its emails.
- **Password.** Before the account is created, the invited address must enter a 6-digit code mailed to
  it. `POST /auth/local/accept/code { token }` sends the code. It answers `204` when sent;
  `200 { "required": false }` when the invitation needs none; `429 { "code": "code_rate_limited" }`
  past five codes an hour for one link; `403 { "code": "code_locked" }` once the link is locked (below);
  and `503 { "code": "code_send_failed" }` when the mail could not be sent. `POST /auth/local/accept`
  then takes it as `code`. It answers `403 { "code": "address_verification_required" }` without one and
  `400 { "code": "invalid_code" }` for a wrong, expired or superseded one. Nothing is created before the
  code is right, and an address that already has an account gets the same answer as a free one, so a
  link holder learns nothing and cannot take the address as their sign-in name.
  - The three newest codes stay valid for 15 minutes each, so asking for another does not cancel one
    already received.
  - After 20 wrong codes for one link, password sign-in for that link answers
    `403 { "code": "code_locked" }` until the invitation is reissued. Reissuing gives a new link with
    fresh limits and cancels the old link's codes.
  - `GET /auth/invite-doors` says whether the code step applies (`passwordNeedsCode`).
  - No code is asked for the operator's break-glass invitation (`pnpm tenant:local-admin`), or on a
    self-hosted deployment that has no way to send mail (no SMTP). There, the person who hands over the
    link is the only check on the address, so give a link only to the person it is for. The hosted
    service never skips the code: a workspace there that cannot be mailed answers
    `403 { "code": "address_proof_unavailable" }` on both routes, and the invitation page offers only
    its single sign-on methods.
  - The administrator's list of pending invitations (`GET /members/invites`) marks a locked link with
    `codeLocked: true`.
  - A dead link gets the same `404` from both routes.

### The workspace invite link

A workspace has at most one reusable invite link (`wil_…`). Anyone who opens it and signs in
with a proven address joins as a member; it never makes an administrator or a guest, and never buys a
seat. All four routes need a workspace administrator:

- `GET /members/invite-link` answers `{ link, joins, doors, choices }`. `link` is `null` when there is
  none; otherwise it carries `url`, `state` (`live`, `expired` or `used_up`), `expiresAt`, `maxUses`,
  `useCount`, `allowedDomains`, `seatRefusals` and `lastSeatRefusalAt`. `joins` lists the newest 50
  people who joined through any of the workspace's links, `viaCurrentLink` and `stillMember` marking
  each. `doors` says whether password sign-in can take a link (`password`, which needs mail) and how
  many identity-provider connections are enabled.
- `POST /members/invite-link { expiresInDays?, maxUses?, allowedDomains?, requireApproval? }` creates the link, or
  replaces the live one; the replaced link stops working in the same transaction, and settings not
  given carry over. `expiresInDays` is one of 1, 7, 30, 90 or `null` (never; default 30). `maxUses` is
  1 to 10,000 or `null`. `allowedDomains` holds up to 20 domains, matched exactly against the joiner's
  verified address. Answers `400 { "code": "no_way_in" }` when no sign-in method could take a link, and
  `invalid_expiry`, `invalid_max_uses`, `invalid_domain` or `too_many_domains` for bad settings.
- `PATCH /members/invite-link` changes the same settings on the live link (`404` without one). A given
  `expiresInDays` counts from now.
- `DELETE /members/invite-link` turns it off (`204`, `404` without one). Creating a link afterwards
  makes a new token.

The link works on the invitation routes: `GET /auth/login?invite=wil_…`, `GET /auth/invite-doors?token=wil_…`
(`kind: "link"`, `email: null`, `allowedDomains`), and the password routes below. Through an identity
provider the address must be verified as above; outside the domain list the sign-in is refused with
`/login?error=invite_link_domain`. With password sign-in the joiner sends `email` with the token:
`POST /auth/local/accept/code { token, email }` mails the code (at most 30 codes an hour per link, on
top of the per-address budget; `403 { "code": "address_proof_unavailable" }` without mail), and
`POST /auth/local/accept { token, email, code, password }` creates the account. Both answer
`400 { "code": "invalid_email" }`, `403 { "code": "invite_link_domain" }`, and the accept route also
`409 { "code": "identifier_taken" }` when the address already signs in to the workspace. A full paid
workspace answers `402 { "code": "seat_limit" }` (identity provider: `/login?error=seat_full`); the
refusal is counted on the link and the administrators are emailed at most once a day per link. An
expired, used up, replaced, turned off, unknown or another workspace's link is the same `404`, and
`GET /auth/invite-doors` limits such lookups to 30 per source per 15 minutes.

**Approval.** With `requireApproval: true` (a setting of the link, off by default), a person who passes
every check above does not join: a join request is filed instead. They get no member row, no seat and no
session; an identity-provider sign-in is sent to `/invite?requested=1`, and `POST /auth/local/accept`
answers `202 { "pending": true }` (the password is kept hashed in the request until it is decided). Asking
again while a request is pending is the same request. Administrators are emailed at most once a day per
link, and `GET /members/invite-link` reports `pendingRequests`.

- `GET /members/invite-link/requests` lists the pending requests, oldest first (at most 100, with `total`).
- `POST /members/invite-link/requests/{id}/approve` makes the person a member (`200 { sub }`) and emails
  them. It never buys a seat: a full paid workspace answers `402 { "code": "seat_limit" }`, and the request
  keeps waiting with `lastRefusal: "seat_limit"`. `409` with `identifier_taken` or `address_taken` when the
  address already belongs to someone in the workspace.
- `POST /members/invite-link/requests/{id}/deny` ends the request (`204`) and emails the address it was
  made with. The person may ask again through the link.
- A request lapses after 30 days. A decided, lapsed or another workspace's request is `404
  { "code": "request_not_found" }` on both routes.
- Turning approval off leaves the waiting requests pending and approvable. A request also stays
  approvable after its link is replaced or turned off: approving is the administrator's decision.

**SCIM.** While SCIM provisioning is on (an unrevoked SCIM token exists), the identity provider decides
who is a member, so invite links are off: `POST /members/invite-link` answers `409
{ "code": "scim_managed" }`, `GET` reports `scimManaged: true`, a live link admits nobody (the same `404`
as a dead link), and approving a request answers `409 { "code": "scim_managed" }`. Revoking every SCIM
token turns links back on.

On the hosted service, `GET /auth/login?invite=<token>` through the platform connection also passes the
token to the Wikistead account issuer as the authorization parameter `wks_invite`. Someone without a
Wikistead account can then create one from that sign-in page, and once the address is confirmed the
issuer sends them back to the invitation page (`/invite?token=…` on the same workspace), where they
sign in again and accept. The parameter grants nothing; the rules above apply at sign-in. It is sent
only when the deployment declares `PLATFORM_OIDC_SUBJECT_NAMESPACE=wacct_` (the platform connection is
the account issuer), never to a workspace's own identity provider.

On the same hosted deployment, a browser that already holds a live session of this workspace that came
through the Wikistead account issuer is sent straight back by `GET /auth/login?connection=platform`
(`303` to the sanitised `returnTo`) instead of signing in again. That is how the workspace switcher moves
between an account's workspaces. It does not apply with `invite` or `switchAccount=1`, to a session of
another workspace, or to a session that came through a password or the workspace's own identity
provider. `GET /auth/login-options` also carries `accountHomeUrl`: the address of the account's own
list of workspaces, or `null` on a deployment without Wikistead accounts (self-host).

## Authors whose account was deleted

When a person deletes their account in a workspace, the content they wrote there stays, and every
field that named them as its author or actor — a comment's `authorSub`, a page's `createdBy` /
`updatedBy`, a revision's `createdBy`, an activity feed `actor` — now carries a subject that starts
with `wdel_`. One erasure uses one such subject for all of its rows, and it is not linked to the
person, their address or their old subject anywhere in the workspace. The display-name fields next to
it are `null`. Render it as "Deleted user"; never show the subject itself. `wdel_` is reserved: no
sign-in, invitation or provisioning call can create a member with such a subject. Removing a member
(`DELETE /members/{sub}`) is unchanged and does not rewrite authorship.

## Leaving a workspace

- `POST /me/leave` removes you from the current workspace at once (`204`). It takes no body and no
  subject: it is always you, in the workspace named by the host. It needs a signed-in browser session;
  an API key is refused with `403 session_only`, and a guest token with `401`.
- Leaving ends your sessions here and revokes your API keys and MCP tokens in this workspace. What you
  wrote stays and stays attributed to you (unlike account deletion, authorship is not rewritten). Your
  membership in other workspaces is untouched. An administrator can invite you again.
- The ledger records `member.left` with you as the actor, not an administrator removal.
  - `409 sole_admin`: you are the last administrator and others are still members. Make someone else an
    administrator first.
  - `409 sole_member`: you are the only member. Delete the workspace instead.
  - `409 managed_by_directory`: your organisation's directory (SCIM) manages your
    membership and would add you back. Ask your administrator to remove you.

## Deleting your own account

- `GET /me/deletion` returns whether your account is scheduled for deletion and when, and
  `proofByEmail`: `true` when you have no password, authenticator code or passkey, so you confirm
  with a mailed link instead.
- `POST /me/deletion` schedules it 30 days ahead. Send a fresh `password`, `code` or `passkey` with it,
  as for other sensitive actions; without one the answer is `401 reauth_required`. Scheduling ends
  your sessions and revokes your API keys and MCP tokens, and a confirmation is mailed to you.
  - If you sign in only through single sign-on or a social account, send `emailToken` instead: the
    token from the link `POST /me/deletion/link` mails to the address on your account. The link
    opens Settings → Account, which sends the token for you. It works once, for 30 minutes, only in
    your own signed-in session and only in this workspace; asking for a new link cancels the older
    one. If you did not ask for it, the mail says where to report that: the deployment's
    `SECURITY_CONTACT`, or a workspace administrator when none is set. A member who has a password,
    an authenticator or a passkey cannot use a link, and asking
    for one answers `409 reauth_available`. Other answers: `409 no_email_on_record`,
    `429 too_many_links` (three links per 15 minutes) and `503 mail_unavailable`.
  - `409 sole_admin`: you are the last administrator and others are still members. Make someone else
    an administrator first.
  - `409 sole_member`: you are the only member. Send `deleteWorkspace: true` with `confirmSlug` set to
    the workspace name to remove the workspace together with your account (`400 confirm_mismatch`
    when the name does not match).
  - `409 deletion_already_scheduled`: a request is already pending.
  - `409 managed_by_directory`: your organisation's directory (SCIM) manages your
    membership. Ask your administrator to remove you.
- While a request is pending, signing in succeeds but every other call answers
  `403 account_deletion_scheduled`. `DELETE /me/deletion` cancels the request and restores normal
  access (`409 deletion_not_scheduled` when there is nothing to cancel). On Wikistead Cloud, cancelling
  in one workspace cancels the deletion of your whole account, in every workspace.
- When the 30 days have passed the account is erased as described under
  "Authors whose account was deleted". An administrator cannot make this request for someone else.
  Erasing you does not change the number of seats the workspace pays for; an administrator lowers it
  if they want to.

## Re-authenticating through your Wikistead account

On Wikistead Cloud, a member who signed in to the workspace with their Wikistead account can prove it is
them by signing in to that account again, instead of with a workspace password, code or passkey.

- `GET /me/recovery-codes` carries `issuerReauth: true` when the current session may do this.
- `POST /auth/reauth/start` (session cookie, same-origin, body `{ "returnTo": "/path" }`) answers
  `{ "url": "…" }`. Send the browser there. The account asks for the password (and the second factor, if
  the account has one) even when it is already signed in, and the browser comes back to `returnTo` with
  `?reauth=ok` or `?reauth=failed`. Any other session gets `404`.
- After `reauth=ok`, send `"issuerReauth": true` in place of `password`, `code` or `passkey` with the
  sensitive request. Every request that asks for a password, code or passkey accepts it: issuing recovery
  codes (`POST /me/recovery-codes`), resetting second factors (`POST /me/factors/reset`), linking and
  unlinking a sign-in method (`POST /me/connections/:connectionId/link/start`, `DELETE /me/connections/:connectionId/link`),
  the data export (`POST /me/data-export`), account deletion (`POST /me/deletion`) and workspace removal
  (`POST /tenant/removal`). It is accepted once, from the same browser session, within five minutes;
  otherwise the answer is `401 reauth_required`.

A workspace administrator who signed in with their Wikistead account and its second factor counts toward
the rule that someone must be able to meet a second-factor requirement before it is turned on: their own
sign-in is enough for "any second factor" (or "authenticator app" when they used one). "Passkeys only"
still needs two passkeys, and a sign-in with a recovery code meets only "any second factor".

## Downloading your own data

A member can download what the workspace holds about them. None of these calls takes a person or an
export id: it is always you, in the workspace named by the host. They need a signed-in browser
session; an API key is refused with `403 session_only` and a guest token with `401`.

- `POST /me/data-export` asks for an export. Send a fresh `password`, `code` or `passkey` with it, as
  for other sensitive actions; without one the answer is `401 reauth_required`. It answers `202` with
  `{ export: { status: "pending", requestedAt, ... } }` and the archive is built in the background.
  `409 export_pending` means one is already being prepared; only one can be pending at a time.
- `GET /me/data-export` returns `{ export }`: `null`, or `status` (`pending`, `ready` or `failed`),
  `requestedAt`, `readyAt`, `expiresAt`, `sizeBytes` and, for `failed`, `failure` (`too_large` or
  `error`). Asking again after a `failed` or an expired export is allowed.
- When the archive is ready you are mailed a link to Settings. `GET /me/data-export/download` returns
  the zip as an attachment (`application/zip`). Anyone else, a missing export and an expired one all
  answer `404`. The file is deleted seven days after it was built.
- The zip holds `profile.json` (your profile and settings, sign-in methods as kinds and dates, your
  sessions, API key names and dates, and watches), `contributions.json` (the pages you created and the
  comments you wrote, with page titles and links) and `pages/<title>-<id>/index.md` for each page you
  created, as Markdown with its images. Only what you can still view is included. Passwords, second
  factor secrets, API keys and their hashes, other people's comments, names and email addresses are
  never included.

## Outbound webhooks

A tenant admin registers an https endpoint (`POST /webhooks`, `GET /webhooks`, `PATCH /webhooks/{id}`,
`DELETE /webhooks/{id}`). Wikistead sends it a thin, signed `POST` for each event it subscribes to. The body
is JSON, `{ "id", "type", ...thin payload }`, and carries ids, never titles or content.

Every attempt carries these headers:

| Header | Value |
| --- | --- |
| `Content-Type` | `application/json` |
| `User-Agent` | `Wikistead-Webhooks/1` |
| `X-Wikistead-Event` | the event type, for example `page.published`; equals the body `type` |
| `X-Wikistead-Delivery` | the event id (a UUID, equals the body `id`). The same on every retry and for every endpoint: it is the deduplication key |
| `X-Wikistead-Timestamp` | Unix seconds when this attempt was signed. Fresh on every attempt |
| `X-Wikistead-Signature` | `sha256=` and the lowercase hex HMAC-SHA256 of `<timestamp>.<raw body>`, keyed with the endpoint's secret |

Verify the signature over the raw request bytes with a constant-time comparison, and reject a timestamp more
than 5 minutes away from your clock. Because the timestamp is fresh on every attempt, a retry that arrives a
day later still verifies:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

function verify(rawBody, headers, secret) {
  const ts = headers['x-wikistead-timestamp']
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex'))
  const given = Buffer.from(headers['x-wikistead-signature'] ?? '')
  return given.length === expected.length && timingSafeEqual(given, expected)
}
```

**Delivery is per endpoint.** Each endpoint has its own attempts and its own schedule: an endpoint that answered
`2xx` is never sent the event again because another endpoint is down. Delivery is at least once and not ordered,
so deduplicate on `X-Wikistead-Delivery`. Any `2xx` within 10 seconds is a success. Everything else (a redirect,
`4xx`, `5xx`, a timeout, a TLS or DNS failure) is a failure and is retried, including `410`.

**Retries.** After each failed attempt the next one comes after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours
and 15 hours, each with up to 10 percent jitter. That is 7 attempts in all; the last is about 23 hours and
36 minutes after the first, and then the delivery is given up. A given-up delivery is kept for 7 days for the
admin view and then deleted.

**The on/off switch.** `PATCH /webhooks/{id}` with `{ "active": false }` turns an endpoint off from that moment
and cancels its queued and retrying deliveries; an attempt already in flight may still arrive once. Events that
happen while it is off are not sent to it, and nothing is replayed when it is turned back on with
`{ "active": true }`, which delivers from the next event. Turning it on needs the `webhooks` entitlement (`402`
without it) and resets `failureCount`. Any other body is a `400`; another tenant's id is a `404`. The response
is the endpoint as `GET /webhooks` lists it: `url`, `eventFilter`, `active`, `failureCount`, `createdAt`,
`disabledReason` (`null`, `"manual"` or `"failing"`), `disabledAt`, `lastSuccessAt`, `lastFailureAt` and
`lastFailure` (an HTTP status or an error class, never a response body).

**Automatic turn-off.** When a delivery is given up and the endpoint answered no `2xx` since that delivery's first
attempt, the endpoint is turned off with `disabledReason: "failing"`, its other queued deliveries are canceled,
and every tenant admin is emailed once. An endpoint is therefore turned off after about a day of continuous
failure, not after a number of attempts.

## Coverage

The OpenAPI file documents the stable member integration surface. These areas are not in it; each has
its own contract:

- The browser session flows (`/auth/*`).
- The admin console API (`/admin/*`).
- Billing (`/billing/*` and its payment-provider webhooks).
- The AI assist surface (`/ai/*`). It needs the entitlement, the tenant's opt-in, and a BYOK provider
  set for that tenant through `/admin/ai-provider`. Usage is metered on the provider call, not on the
  response reaching the caller: closing the connection early, even before any output arrives, does
  not cancel the charge. A provider call that fails before producing anything is not metered. The
  built-in assistant's tool loop (`POST /ai/assistant/stream`) ends its SSE stream with a
  `stoppedReason` of `end_turn`, `max_turns`, `deadline` or `authz_denied`. The turn and time limits
  behind `max_turns` and `deadline` are set per deployment (`AI_TOOL_LOOP_MAX_TURNS`,
  `AI_TOOL_LOOP_DEADLINE_MS`; see the environment reference).
- The MCP endpoints (`/mcp*`), documented through MCP itself. `initialize` answers the client's
  `protocolVersion` when it is `2024-11-05`, `2025-06-18` or `2025-11-25`, and `2025-11-25` otherwise.
  Later requests may send `MCP-Protocol-Version`; an unsupported value is a `400` and a missing header
  is accepted. A cross-origin `Origin` is a `403`. The OAuth authorization server describes itself at
  `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource`. It sends `iss`
  on every authorization response (RFC 9207), the requested `scope` in a bare 401's
  `WWW-Authenticate` challenge, and supports a rotating `refresh_token` grant (listed in the metadata's
  `grant_types_supported` and in each Dynamic Client Registration response's `grant_types`, RFC 7591),
  so a client does not have to sign in again every hour.
- The anonymous public reader (`/public/*`).
- The probes (`/healthz`, `/readyz`). `/healthz` also returns the running `version`, and
  `/admin/version` adds the `commit` for a workspace admin.

The `api-inventory` test (`apps/server/src/__tests__/api-inventory.test.ts`) keeps the spec and the
route table from drifting: adding a member route without documenting or explicitly excluding it fails
the build.

The browser session flows redirect to `/login?error=<reason>` on refusal rather than returning a JSON
error body — the OIDC callback (`/auth/callback`) does.
`access` stays deliberately vague (no enumeration); `seat_full` and `address_taken` are the two refusals
specific enough to name (a billing wall, and "this address already belongs to a member here —
sign in that way, then add this provider from account settings"). On Wikistead Cloud,
`second_factor_required` says the workspace requires two-factor authentication and the Wikistead account
sign-in did not include it. Neither carries an API-key error body,
since neither reaches a caller that would parse one.

A subject starting with `wacct_` (a Wikistead account) is reserved: every sign-in route answers it with
the same vague `access` refusal — a workspace's own OIDC connection, SAML, the bearer path, and SCIM
(`400 invalidValue`). The one exception is the platform connection on a deployment that sets
`PLATFORM_OIDC_SUBJECT_NAMESPACE=wacct_`, which accepts a subject of the exact form `wacct_<uuid>`.
Where that variable is unset, `/mcp` also answers such a subject with its uniform 401.

## Background processing

Several routes queue work a background worker settles later (imports, webhook delivery, email, search
indexing) rather than doing it inline — the initiating response (e.g. `202` from `POST
/spaces/{spaceId}/import`) is not itself completion. These workers skip a workspace whose removal has
been requested (`POST /tenant/removal`): nothing queued for it runs during its thirty-day grace, and a
restore (`DELETE /tenant/removal`) lets it resume. The one exception is the mail that announces the removal
itself: the request, a reminder a week before the purge, and a restore are each mailed to every administrator
through the same queue while the workspace is frozen. While the grace runs, every write answers `423
workspace_removal_pending`; `GET /tenant/removal-notice` tells any signed-in member whether a removal is
scheduled and the purge date.

When the grace has passed, a daily sweep removes the workspace from every store. From the moment the sweep
has claimed it, a restore answers `410 removal_grace_expired` even if the clock and the request raced. Billing
never refuses a restore: on Wikistead Cloud the removal request only schedules the subscription to end with the period
already paid, a restore before then keeps it, and a restore after it leaves the workspace on the Free plan.
The restore's answer (and `GET /tenant/removal`) then carries `paidPlanEnded: { at }`, which an administrator
can clear with `DELETE /tenant/removal/plan-notice`.

That single-request import is meant for small archives; for a large one, or one that must not be imported twice if a proxy times the request out, issue an upload
(`POST /spaces/{spaceId}/imports/uploads`), PUT the zip to it and confirm — the import then always runs as a background job with no request-size cap.

Either route also takes a single Markdown, HTML or Word (`.docx`) file instead of a zip: send
`fileBase64` and `fileName` in place of `zipBase64`, or pass `fileName` when issuing the upload. The upload
destination is signed for `Content-Type: application/octet-stream` (for a zip too). The file's kind is
decided by its content; the name is a label and a tie-breaker. A `.docx` always runs as a background job
(`202`). Refusals carry their own `code`: `unsupported_type`, `legacy_doc` (an old `.doc`) and `not_utf8`
answer `400`; `file_too_large` answers `413` with `limitBytes` (10 MiB for Markdown and HTML, 50 MiB for
`.docx`). A job that fails says why in `errorCode` on `GET /spaces/{spaceId}/imports/{importId}`
(`docx_unreadable`, `conversion_timed_out`, and the other codes above).

`/admin/*` responses are shaped for the console screen that reads them and change without a version
bump — e.g. `GET /admin/sso-exemptions` carries an `isAdmin` field so that screen can answer the one
question its own refusal tells an operator to act on. Not part of the OpenAPI-covered surface above.

`GET /admin/public-spaces` (`/admin/*`) lists the spaces of the caller's workspace that are on the web
(their own public switch is on), as `{ spaces: [{ id, name }], truncated }`, sorted by name and capped
at 200; `truncated: true` means more exist than were returned. It
reports each space's own switch; whether anonymous readers reach it also depends on the workspace's
master switch (`GET /admin/public-settings`). Workspace admins only, and anybody else gets a `404`, so
the answer never confirms whether the workspace has public spaces. Managing a space does not open it.
`GET /public-surface` reads that master switch for any member of the workspace, as `{ publicEnabled }` and
nothing else, so a space or page manager who is not an admin can be told why publishing to the web is
closed. A share-link guest token is refused. `/admin/public-settings` stays the admin-only read and write.
`GET /admin/public-pages` is its page counterpart: the pages made public on their own (their own
public setting, not only through a public space), as `{ pages: [{ id, title, spaceId, spaceName }], truncated }`,
sorted by space then title, capped at 200 the same way, trashed pages left out. Same gate and the same `404`.

`/admin/public-settings` also carries `allowCopy`: whether readers may copy this workspace's web-published pages into
their own workspace (on unless an admin turned it off). `PUT` takes `enabled`, `allowCopy` or both, and answers both.

## Copying a web-published page

`POST /public-copy` with `{ source, spaceId, lang? }` copies a web-published page into a space of the caller's
workspace as a draft only the caller can see, and answers `201 { pageId }`. `source` is the page's public address
(`https://<host>/pub/<pageId>`) on this deployment; the host is looked up in the deployment's own workspaces and is
never fetched. The source must be anonymously readable, published and not trashed, and its workspace must publish to
the web and allow copying; every other source, including one in no workspace, is the same `404`. The copy holds the
published body and only the attachments that are themselves public (any other attachment reference keeps its label
text), never child pages, and ends with a line naming the source in `lang`. Creating it needs the same rights as
creating any page in that space (`403` otherwise). Each account may copy 20 pages an hour (`429` with `Retry-After`).
`GET /public-copy/preview?source=` answers `{ title, address }` through the same gate. Both need a member session; a
share-link guest is refused. The anonymous `GET /public/pages/{id}` carries `copy: { enabled, accountSignInUrl }`, where
`accountSignInUrl` is the Wikistead account sign-in on Wikistead Cloud and `null` elsewhere.

The crawler-facing `/pub/{id}` shell describes a page with its title, description, canonical address, OpenGraph and
Twitter tags and a schema.org `Article` in JSON-LD, all from the published version. `/sitemap.xml` lists the
workspace's anonymously readable, published, indexable pages and its public, indexable spaces.

`GET /spaces/{spaceId}/pages/tree-placeholders` resolves the sidebar tree's invisible-page placeholder
walk for one branch, resumable across calls, returning `{ placeholders, placeholderCursor?, restarted }`
— a present `placeholderCursor` means more of the walk remains and a follow-up call presenting it
(`?cursor=`) continues from where the first left off, examined once, never re-examined or re-reported.
The cursor is an opaque bearer token (`tree-placeholders-pointer.ts`) naming a short-lived Valkey record
holding the walk's actual state — never a raw offset, page id, or self-contained payload a client could
read anything out of. Storage is the opacity boundary, scoped to `(tenant, subject, space, branch)` on
every read (a token presented under a different scope is treated as a miss, not resolved against the
wrong record); TTL is 15 minutes, extended on every use, and the record is deleted on natural completion.
`restarted: true` marks a response whose cursor was presented but no longer resolves (expiry, eviction,
process restart) — the walk recovers within the same request using freshly-recomputed seeds rather than
returning an error, so the caller must replace what it already holds for this branch rather than append
to it. A record write failure (Valkey unreachable, not a cache miss) fails the request
loudly rather than degrading to a 200 with the cursor silently omitted.

`POST /spaces/{spaceId}/pages/ancestors` batches ancestor TITLES (root-first) for a set of page ids in
one round trip — the assistant panel's page cards use it to draw a breadcrumb without one request per
card. Different from `GET /spaces/{spaceId}/pages/{pageId}/path` above: that answers a sidebar
tree-window position with no titles at all, this answers titles with no cursor. Every id is
independently re-authorized (never trusted from the caller's own prior search/list result) — an origin
id the caller may not view is omitted from the response entirely, and an origin the caller can view
whose ancestor chain is only partly visible answers with the longest visible root-first prefix, same
existence-hiding and truncation rules the rest of this API already follows.

`POST /admin/connections/{id}/supersede` declares that `{id}` (a live connection)
supersedes another connection given as `oldConnectionId` in the body — the recreate-an-IdP-connection
rescue: it links every member the retiring connection minted to the same subject under the new
connection, so a re-created OIDC provider does not seat them as new members. Refused (409) unless the
two connections share both `issuer` and `client_id`, and again if the new connection has already
seated a different member at a subject the re-key would claim (`supersession_collision`, naming both).

Test sign-in (`/admin/*`, not part of the OpenAPI-covered surface):
`POST /admin/connections/{id}/test-sign-in` (OIDC, `manage_connections`) returns `{ url }` to open in a
new tab. They need a
browser session (400 `session_required` otherwise) and work on a saved but switched-off connection. The
IdP round trip lands on `/admin/auth/test-result/{resultId}`; it creates no session, member or seat.
`GET /admin/sign-in-tests/{resultId}` returns `{ kind, connectionId, connectionName, ok, error, claims,
at }` to the session that started the test only (404 for anyone else); `claims` carries `sub`, `email`,
`emailVerified`, `name`, `groups`, `groupsTrusted`, `memberSub` and `match` (what a real sign-in would
do), never tokens. `GET /admin/connections` carries `lastTestSucceededAt`, and
`GET /admin/login-methods` carries `ssoRequired.testEvidence`.

Not-a-member: a federated sign-in whose identity verified but who has no membership and is
not admitted by the enrolment policy is redirected to `/login?error=not_member`, with an HttpOnly
`wst_login_notice` cookie scoped to `GET /auth/login-notice` (public; 404 without that cookie), which
returns `{ email, name, switchAccountUrl }`. `switchAccountUrl` restarts the same connection with
`switchAccount=1` (OIDC `prompt=select_account`/`login`, SAML `ForceAuthn`).

The plan-downgrade reconciling batch's automatic custom-domain revocation (background, not a route —
`pnpm plan:reconcile`) never deletes a domain registered by the
operator via `local-admin --domain` (`source='shell'`). That row is the deployment's own entrance on a
host with no web route to re-prove ownership through, not a tenant capability a plan governs; only
`local-admin --domain` can remove it, mirroring the tenant's own
`DELETE /admin/custom-domains/{domain}` (`/admin/*`, not part of the OpenAPI-covered surface), which
already refuses to delete the same row.

`GET/PUT/DELETE /admin/ai-provider` (`/admin/*`, not part of the OpenAPI-covered surface) holds a
tenant's own BYOK AI provider config (`provider`: `anthropic`, `openai`, `gemini`, or
`openai-compatible`; `openai-compatible` is the only one that takes an admin-supplied `baseUrl`,
refused (400) unless the operator has opted the deployment into `AI_ALLOW_CUSTOM_ENDPOINT`, and
routed through the same SSRF guard `resolveCustomEndpoint`/`streamingCustomEndpointFetch` use for it
— never a bare fetch — plus an encrypted key and a required `model`). `GET` never returns the key (or,
for a non-`openai-compatible` row, `baseUrl`); a `PUT` omitting `apiKey` keeps the existing encrypted
value unless the destination (`provider` or `baseUrl`) changed, in which case `apiKey` is required —
a stored key never carries over to a new destination; `apiKey: null` is refused (400) — clearing goes
through `DELETE`, not a null write — and a non-string `apiKey` is refused (400) rather than reaching
the byte-length check. This is the config `/ai/ask` resolves per tenant (see Coverage above); it is
separate from `/admin/ai-settings`, which only toggles whether the tenant has opted in.

`GET /ai/capability` (member-facing, `/ai/*`) also carries `customEndpointAllowed`: the deployment's
`AI_ALLOW_CUSTOM_ENDPOINT` boot-time flag, as a plain boolean — never a key or an address. It only
matters on a self-hosted deployment (Wikistead Cloud never offers `openai-compatible` at all, regardless of this
value); the admin console uses it, together with `GET /entitlements`'s `selfHosted`, to show the
`openai-compatible` provider option disabled with a named reason instead of letting an admin select it
and hit the `PUT /admin/ai-provider` 400 above.

The plan and billing reads the app draws its screens from are also outside the OpenAPI file.
`GET /entitlements` carries the resolved levers, `maxSeats` (`null` = unlimited), `requiredPlans` and
`seatsPurchasable`. `requiredPlans` maps each feature the current plan lacks to the lowest plan key
that includes it, and `maxSeats` to the lowest plan with room for more members. It is derived from the
registered plan table and is empty on a self-hosted deployment. `seatsPurchasable` says whether the
current plan sells seats. `GET /billing/status` carries `billingCustomer`: whether the workspace has a
billing customer. It is `null` when billing is off or the answer is not available. `GET /billing/status`
also carries `grant`: a plan given outside Stripe (a voucher, or given by the operator) while it counts,
as `{ plan, seats, endsAt, lapsesAt, source, paidPlan }` (`endsAt: null` = no end; `lapsesAt` is when its features stop, the end plus
the downgrade grace; `paidPlan` is the plan paid for without it), or `null`. In `GET /billing/usage`, the AI token row's
`allowance` is always `null`, because AI runs only on the workspace's own provider key and no plan
number caps it.
`GET /billing/usage` also carries, in `seats`, the resolved seat cap as `seatLimit` (`null` = unlimited) with
`seatLimitSource` (`subscription`, `grant`, `plan` or `unlimited`) beside the raw `seatQuantity` (the quantity
paid for, never raised by a plan grant), which is `null` on plans that have no subscription quantity; and, in `storage`, the plan's own figure as `limit` (`null` = no
limit) whatever the enforcement phase, while `allowance` stays the enforced number. `GET
/members/group-sources` answers `{ "available": boolean }` to any signed-in member: whether the workspace has a
way for groups to exist (a group-carrying sign-in connection, a live SCIM token, or members who already carry
groups). It is display information for the member screens and decides no grant.

The workspace moderation settings are admin console plumbing, outside the OpenAPI file like the rest
of it; both answer `403` to anyone who is not a workspace admin, on read as well as write.
`GET`/`PATCH /admin/abuse-filter` hold the publish checks (`shrinkRatio`, the mass-delete guard as a
ratio in (0, 1], and `bannedWords`). `GET`/`PATCH /admin/guest-limits` hold the guest rate caps:
`{ limits: { publishPerLink, publishPerSession, searchPerLink, searchPerSession, createPagePerLink,
createPagePerSession, attachPerLink, attachPerSession, connectPerLink, connectPerSession,
attachMaxBytes }, windowSeconds }`. Every cap except `attachMaxBytes` is a whole number of requests per
window, per share link or per anonymous session (`connect*` counts joins to live editing);
`attachMaxBytes` is the largest single file a guest may attach. `null` means unlimited, which is the
default. A `PATCH` changes only the keys it sends; `null` clears a cap, and any other value outside 1
to 1,000,000 (a count) or 1 byte to 100 GiB (the size) refuses the whole request with `400` and
`code: "invalid_guest_limit"`, writing nothing. `windowSeconds` is the deployment's `API_RATE_LIMIT_WINDOW_S`
(60 by default), the window every count is counted over. Members are never limited by these caps. `GET /spaces/{id}/abuse-filter` (space
moderators) also returns `hasEditShareLink`: whether a guest can currently edit through some share link
on the space or on one of its pages (the grant is confirmed, not just the link row), or `null` when that
could not be settled.

Deleting a page is one route. `DELETE /pages/{pageId}` moves the page and its subtree to the trash, where it stays
restorable (`POST /pages/{pageId}/restore`) for 30 days. `DELETE /pages/{pageId}?permanent=true` deletes it permanently,
and the server picks the pathway from the page's state: a live page is deleted directly (`400` with
`code: "delete_mode"` when the space's delete mode is trash-only), and a trash root is purged under every mode.
`permanent` takes exactly `true` or `false` (the default); any other value is `400` with `code: "invalid_parameter"`.
Permanent deletion needs the `delete` permission on the page: without it the answer is `404`, the same for a live, a
trashed and an absent page, so it never tells whether a page is in the trash. A trashed page that went into the trash
with an ancestor is `404` too (restore or purge its trash root). The caller also needs `delete` on every page under it:
if even one of them is not theirs to delete (for example someone's private page in a shared folder), the whole request
is refused with `403` and `code: "delete_subtree"`, and nothing is deleted. A permanent deletion removes the subtree's
revisions, comments, tags, outgoing links, checkbox history and share links with it; attachments and revision bodies
are queued for erasure after the same 14-day grace as a deleted file, and the pages leave search through the reindex
outbox. Share links to a deleted page answer like unknown links. The old `DELETE /pages/{pageId}/purge` and
`DELETE /pages/{pageId}/permanent` routes are gone and answer `404`.

Deleting a stored file (`DELETE /attachments/{id}`, and replacing or clearing an avatar, a space icon or the workspace logo) removes the record at once and queues the
stored file for erasure after a fixed grace of 14 days (a point-in-time restore of the database can bring the record back, and it must still find its file). The file is not
served after the delete: a repeated `DELETE`, a download and an inline view of a deleted attachment all answer `404` (a deleted attachment no longer answers `410`, and a repeated
delete is no longer an idempotent `204`).

`pnpm --filter @wikistead/server attachment-orphan-count` (background, not a route; unscheduled — an
operator runs it by hand, same as `storage:gc`/`revisions:gc`) reports two non-destructive counts:
attachments no live page/draft/revision/template/comment still references, and revision rows already
past their plan's retention window plus 30 days. Report-only: this command never removes anything,
and automatic deletion is not built yet.

`GET /pages/{pageId}/embed/frameability` is UI plumbing behind the `:::embed-external`
macro, not part of the OpenAPI-covered surface: given an already-allowlisted URL, it answers whether
that URL refuses to be framed (`X-Frame-Options` / CSP `frame-ancestors`, read from a headers-only
`safeFetch` — the same page-view gate and provider allowlist as `GET /pages/{pageId}/embed`, so the
SSRF-exposed population is identical). A probe that cannot answer (timeout, a redirecting URL) verdicts
`embeddable` — a missed refusal is today's shipped behavior; a false refusal would replace a working
embed with a sentence. Verdicts are cached per full URL, not per host.

`/auth/link-callback` is a second OIDC-round-trip landing point, distinct from
`/auth/callback`: it completes an account-settings request to link an additional connection to the
*already signed-in* member, rather than starting a session. It redirects to `/settings/account/security`
with `?linked=1` or `?linkError=<reason>` — never JSON — and, unlike `/auth/callback`, is bound to the
session that started it (refusing a link completed in any other session, the linking-CSRF defence).

`DELETE /me/connections/{connectionId}/link` (`/me/*` account-screen plumbing, not part of the
OpenAPI-covered surface, its sibling `/me/connections/{connectionId}/link/start` excluded the same way)
removes the calling member's own link to that connection, re-authenticated (password, a confirmed TOTP
code, or a passkey — the same proof `/auth/link-callback` requires to add one). Refused `409
last_way_in` when this would leave the member with no way to sign back in: the check excludes the LINK
being removed but not the connection's ability to mint this member's sub again on a future sign-in
(the connection itself can still hand this member back the same identity), since unlinking does not
sever that. Unlike the admin's
connection-wide delete (`DELETE /admin/connections/{id}`), this touches one member's one link.

If the removed connection no longer admits this member's sub — it's disabled, gone, or was never this
member's own mint-derived origin to begin with, an ordinary second sign-in link — its per-connection group
slice (`member_connection_groups`, the union mechanism behind a login's group-derived roles) is revoked
in the same transaction as the link removal, and `members.groups`/the matching FGA membership tuples are
recomputed immediately rather than left to lapse at a next sign-in that may never come. A connection
that still mints this member's sub keeps its slice — removing the link row doesn't close that sign-in route, so
revoking the slice too would look like a real access change without actually restricting anything.

`GET /me/factors` (`/me/*` account-screen plumbing) also answers whether the second factor applies to
the calling member at all: `appliesToMe` is true only when they can sign in through the product's own
password sign-in (they hold a password, the deployment's `LOGIN_METHODS` admits `local`, and the tenant has
local sign-in on). A second factor is never asked for after an identity-provider sign-in, so for an
IdP-only member it is false. `password` carries the same answer as `canChange` together with
the length rule `POST /auth/local/password` enforces (`minLength`, `maxLength`, counted in code points).

`GET /me/sessions`, `DELETE /me/sessions/{id}` and `POST /me/sessions/sign-out-others` (`/me/*`
account-screen plumbing) list and end the calling member's own browser sessions in the current tenant.
They answer only a request authenticated by the session cookie; an API key or other bearer gets `404`.
A cookie request must also prove it came from the app's own origin (`Sec-Fetch-Site: same-origin`, or
an `Origin` naming this host when that header is absent), the same check the password sign-in uses;
anything else, including a request from a sibling subdomain, is `403`. API keys are not sessions and
keep working after `sign-out-others`.
Each row carries an opaque `id` (a one-way digest of the session id, never the cookie value), `current`,
the `door` it signed in through (`local`, `local+factor`, `federated`, `operator`, and on Wikistead Cloud
`account` / `account+factor` for a sign-in with a Wikistead account without or with its second factor —
the workspace's second-factor policy applies to these two, unlike `federated`), `createdAt`, and
`lastActiveAt` (epoch ms, accurate to about an hour), and `device`: a coarse browser and operating system
label such as `Chrome · macOS`, reduced from the `User-Agent` at sign-in, or `null` when it was not
recognised or the session predates the field. The raw `User-Agent` and the client's IP address are not
stored, so there is no location. At most
50 rows are returned, current first, with the rest counted in `more`. Deleting the current session is
refused `409 current_session` (that is `POST /auth/logout`); an `id` that is not one of the caller's own
sessions here, including their session in another tenant, is `404`. `sign-out-others` ends every session
of the caller in this tenant except the one making the request.

`GET /me/connected-apps` and `DELETE /me/connected-apps/{clientId}` (`/me/*` account-screen plumbing, same
rules as the session list: session cookie only, same-origin proof, `404` for anything that is not the
caller's) list and disconnect the apps the calling member connected through MCP in the current workspace. A
row carries `clientId`, the `name` the app registered itself under (unverified, or `null`), the `hosts` it
registered to receive sign-ins at, `access` (`read` or `write`), `connectedAt`, and `lastUsedAt` — the newest
token refresh, so approximate. Disconnecting ends every connection the member has with that app and takes
effect on the app's next call. Refresh tokens are revoked with it, so the app has to be approved again.

Security notices. These routes leave their response unchanged and, when they succeed, also
queue an email to the member whose account changed: `POST /auth/local/password`, a completed `POST
/auth/local/reset` that replaced a password, a confirmed factor (`POST /me/factors/{id}/confirm`, `POST
/me/factors/{id}/passkey` and the two session-less `POST /auth/local/factor/enrol/...` confirmations),
`DELETE /me/factors/{id}` of a confirmed factor, `DELETE /members/{sub}/factors` and `DELETE
/members/{sub}/password-setup` (the notice says an administrator did it), `POST /me/sessions/sign-out-others`
when at least one other session ended, a sign-in method linked (`GET /auth/link-callback`) or unlinked
(`DELETE /me/connections/{connectionId}/link`), and an address change written by
a sign-in or by SCIM (sent to the previous address only). The mail is queued in the same transaction as
the change where there is one, so a refused or rolled-back request queues nothing, and a mail that cannot
be queued never fails the request. It carries no link, token or address, only what happened, when (UTC),
and the coarse browser label above when the member made the change. A second notice of the same kind for
the same member within 60 seconds is folded into the first. Recovery codes keep their own two notices.

`POST /auth/local/factor/recovery` (session-less, read with the second-factor step's cookie) signs the
member in with a recovery code in place of their second factor. A successful answer carries
`recoveryRemaining` (codes usable now), `recoveryLow` (true at three or fewer) and `recoveryReplacement`:
a new code issued in place of the one just used. Only its hash is stored, and the answer is sent with
`Cache-Control: no-store`, so this response is the only place the new code ever appears; the step's
cookie is spent by the same request, so it cannot be asked for again. Using a code therefore leaves the
count where it was. A member who loses the new code creates a new set (`POST /me/recovery-codes`), which
turns off every earlier code.

`GET /me/settings` (documented in the OpenAPI file) carries a
`canOverrideDisplayName` field — the restrictive union that gates the display-name
override: `identitySource` alone answers a different, narrower question (which sign-in method a member's identity
came from), not whether they may currently write an override.

`language` is the member's own mail-language choice: one of the twelve app languages (`en`, `ja`, `de`,
`fr`, `es`, `it`, `nl`, `pt-BR`, `ru`, `uk`, `zh-Hans`, `ko`) or `null` (unset). Mail resolves in this
order: `language`, the workspace's default language (`tenant_settings.default_lang`), `uiLanguage`, then
English. `uiLanguage` is the language the app last showed the member in, as the app reported it: an
observation, not a choice, so it never outranks the two above it. The app writes it with `PATCH
/me/settings` when it differs from what it reads; it takes a known language and cannot be cleared with
`null`. `PATCH /me/settings` validates both against the same `LANGS` the mail resolver and the web
switcher read (`@wikistead/i18n-shared`), and an explicit `language: null` clears the override. Neither
field changes what the app shows; that follows the browser and the language switcher.

`POST /members/invites` and `POST /members/invites/{id}/reissue` accept an optional `language`: the
language the app is showing the administrator. An invitation goes to someone with no account, so there is
no choice of theirs to read. The mail is written in the workspace's default language; without one, in the
administrator's own mail language, then this `language`, then the language the app last showed the
administrator. `POST /members/invites` answers `400 { "code": "invite_email_required" }` when password
sign-in is on and only the missing address keeps that method closed (the address becomes the sign-in name).

`editorDisplayMode` is `live` | `source` | `local` and `editorHideMarks` is a boolean (the
retired WYSIWYG mode became this "hide Markdown marks" preference, applied on top of Live). A `PATCH
/me/settings` that still sends the retired `editorDisplayMode: "wysiwyg"` (a cached older client) is
stored as `live` with `editorHideMarks: true`; an explicit `editorHideMarks` in the same body wins.
`reading` is rejected (400), as it always was. `editorChrome.modesVisible` and `onboardingCompletedAt`
are still accepted and returned for compatibility, but the web client no longer reads either.
