// Identity-provider presets for "add a sign-in method". A preset is only guidance over the generic OIDC
// and SAML configuration:
//   - the steps in that IdP, with its own English menu and field names (untranslated data);
//   - which of our values goes into which field, with copy buttons;
//   - the shortest input (a domain, or the URL the IdP shows), normalised to the exact issuer, since
//     openid-client matches issuers strictly (trailing slash included);
//   - an error naming the field and expected shape.
// Sources are listed per preset. Where the vendor page was unavailable the wording stays generic.
//
// Google and Entra ID map to server presets (routes/admin-connections.ts), which own their issuer and
// branding. Other OIDC presets create a connection named by its label.

export type Protocol = "oidc" | "saml";
export type PresetGroup = "cloud" | "selfHosted" | "custom";

/** One step in the IdP. `kind` picks the sentence, and `path` / `field` / `value` are the IdP's own words. */
export type GuideStep =
  | { kind: "open"; path: string }
  | { kind: "choose"; field: string; value: string }
  | { kind: "pasteRedirect"; field: string }
  | { kind: "pasteAcs"; field: string }
  | { kind: "pasteEntity"; field: string }
  | { kind: "copyClient"; where: string }
  | { kind: "set"; field: string; value: string }
  | { kind: "autheliaYaml" }
  | { kind: "note"; key: string };

/** The one input an OIDC preset asks for to know the issuer. `null`: the issuer is fixed. */
export interface IssuerInput {
  /** i18n key of the field's label */
  label: string
  /** i18n key of the sentence saying where to find the value in the IdP */
  hint: string
  placeholder: string
  /** The shape the IdP publishes, shown in the error when the input does not fit it. */
  shape: string
  /** Turn what the admin pasted into the exact issuer, or null when it does not fit `shape`. */
  normalize: (raw: string) => string | null
}

export interface OidcPreset {
  id: string
  protocol: "oidc"
  group: PresetGroup
  name: string
  /** i18n key of the one-line description under the name in the picker */
  blurb: string
  /** The server preset this maps to. Absent for a preset-less (labelled) connection. */
  serverPreset?: "google" | "microsoft"
  issuer: IssuerInput | null
  /** A fixed issuer, for an IdP that has exactly one (JumpCloud). */
  fixedIssuer?: string
  /** Whether the Entra tenant ID is asked for (server preset "microsoft"). */
  entraTenant?: boolean
  steps: GuideStep[]
  docs: string
}

export interface SamlPreset {
  id: string
  protocol: "saml"
  group: PresetGroup
  name: string
  blurb: string
  steps: GuideStep[]
  /** i18n key: where this IdP shows its metadata (URL or file) */
  metadataHint: string
  metadataPlaceholder: string
  docs: string
}

export type Preset = OidcPreset | SamlPreset;

// ── issuer normalisers ────────────────────────────────────────────────────────────────────────────────

const WELL_KNOWN = /\/\.well-known\/openid-configuration\/?$/;

/** Trim, drop a pasted discovery suffix, and add https:// to a bare host. */
function baseUrl(raw: string): URL | null {
  let v = raw.trim().replace(WELL_KNOWN, "/");
  if (!v) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = `https://${v}`;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.search || u.hash) return null;
    return u;
  } catch {
    return null;
  }
}

const stripSlash = (s: string) => s.replace(/\/+$/, "");

/** Any OIDC issuer: an http(s) URL with no query. The trailing slash is kept exactly as pasted. */
export function normalizeCustomIssuer(raw: string): string | null {
  const v = raw.trim().replace(WELL_KNOWN, "");
  if (!/^https?:\/\//i.test(v)) return null;
  return baseUrl(v) ? v : null;
}

/** Authentik: `https://<authentik>/application/o/<application slug>/`, trailing slash included. */
export function normalizeAuthentik(raw: string): string | null {
  const u = baseUrl(raw);
  if (!u) return null;
  const m = /^(.*\/application\/o\/[^/]+)\/?$/.exec(u.pathname);
  if (!m) return null;
  return `${u.origin}${m[1]}/`;
}

/** Keycloak: `https://<host>[/auth]/realms/<realm>`, no trailing slash. */
export function normalizeKeycloak(raw: string): string | null {
  const u = baseUrl(raw);
  if (!u) return null;
  const m = /^(.*\/realms\/[^/]+)\/?$/.exec(u.pathname);
  if (!m) return null;
  return `${u.origin}${m[1]}`;
}

/** Authelia: its root URL (which may carry a path prefix), no trailing slash. */
export function normalizeAuthelia(raw: string): string | null {
  const u = baseUrl(raw);
  if (!u) return null;
  return stripSlash(`${u.origin}${u.pathname}`);
}

/**
 * Okta: the org authorization server is the Okta domain itself, and a custom authorization server is
 * `/oauth2/<id>` under it (`/oauth2/default` for the default one). A bare domain is enough.
 */
export function normalizeOkta(raw: string): string | null {
  const u = baseUrl(raw);
  if (!u) return null;
  const path = stripSlash(u.pathname);
  if (path === "") return u.origin;
  if (/^\/oauth2\/[^/]+$/.test(path)) return `${u.origin}${path}`;
  return null;
}

/** OneLogin: `https://<subdomain>.onelogin.com/oidc/2`. The subdomain alone is enough. */
export function normalizeOneLogin(raw: string): string | null {
  const v = raw.trim();
  if (/^[a-z0-9-]+$/i.test(v)) return `https://${v.toLowerCase()}.onelogin.com/oidc/2`;
  const u = baseUrl(v);
  if (!u || !/^[a-z0-9-]+\.onelogin\.com$/i.test(u.host)) return null;
  const path = stripSlash(u.pathname);
  if (path !== "" && path !== "/oidc/2") return null;
  return `${u.origin}/oidc/2`;
}

/** The Entra tenant ID the server's Microsoft preset requires (a GUID). */
export const ENTRA_TENANT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── the presets ───────────────────────────────────────────────────────────────────────────────────────

export const PRESETS: readonly Preset[] = [
  // https://developers.google.com/identity/openid-connect/openid-connect (issuer, exact redirect match)
  // https://support.google.com/cloud/answer/6158849 (Credentials > Create credentials > OAuth client ID)
  {
    id: "google", protocol: "oidc", group: "cloud", name: "Google", blurb: "signInPresets.blurbGoogle",
    serverPreset: "google", issuer: null,
    steps: [
      { kind: "open", path: "Google Cloud console > APIs & Services > Credentials" },
      { kind: "choose", field: "Create credentials", value: "OAuth client ID" },
      { kind: "choose", field: "Application type", value: "Web application" },
      { kind: "pasteRedirect", field: "Authorized redirect URIs" },
      { kind: "copyClient", where: "OAuth client created" },
    ],
    docs: "https://developers.google.com/identity/openid-connect/openid-connect",
  },
  // https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app
  // https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc (issuer per tenant)
  {
    id: "microsoft", protocol: "oidc", group: "cloud", name: "Microsoft Entra ID", blurb: "signInPresets.blurbEntra",
    serverPreset: "microsoft", issuer: null, entraTenant: true,
    steps: [
      { kind: "open", path: "Microsoft Entra admin center > App registrations > New registration" },
      { kind: "pasteRedirect", field: "Redirect URI (Web)" },
      { kind: "open", path: "Certificates & secrets > New client secret" },
      { kind: "copyClient", where: "Overview (Application (client) ID, Directory (tenant) ID)" },
    ],
    docs: "https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app",
  },
  // https://developer.okta.com/docs/guides/implement-grant-type/authcode/main/ (Create App Integration,
  // Sign-in redirect URIs, General tab), https://developer.okta.com/docs/guides/customize-authz-server/main/
  {
    id: "okta", protocol: "oidc", group: "cloud", name: "Okta", blurb: "signInPresets.blurbOkta",
    issuer: {
      label: "signInPresets.fieldOktaDomain", hint: "signInPresets.hintOktaDomain",
      placeholder: "example.okta.com", shape: "https://<okta-domain>[/oauth2/<server>]", normalize: normalizeOkta,
    },
    steps: [
      { kind: "open", path: "Admin Console > Applications > Applications > Create App Integration" },
      { kind: "choose", field: "Sign-in method", value: "OIDC - OpenID Connect" },
      { kind: "choose", field: "Application type", value: "Web Application" },
      { kind: "pasteRedirect", field: "Sign-in redirect URIs" },
      { kind: "copyClient", where: "General > Client Credentials" },
    ],
    docs: "https://developer.okta.com/docs/guides/implement-grant-type/authcode/main/",
  },
  // https://developers.onelogin.com/openid-connect/api/provider-config (issuer shape, from its sample).
  // Admin menu names are not documented there, so the steps stay generic.
  {
    id: "onelogin", protocol: "oidc", group: "cloud", name: "OneLogin", blurb: "signInPresets.blurbOneLogin",
    issuer: {
      label: "signInPresets.fieldOneLoginSubdomain", hint: "signInPresets.hintOneLoginSubdomain",
      placeholder: "example", shape: "https://<subdomain>.onelogin.com/oidc/2", normalize: normalizeOneLogin,
    },
    steps: [
      { kind: "open", path: "Applications > Add App > OpenId Connect (OIDC)" },
      { kind: "pasteRedirect", field: "Configuration > Redirect URI's" },
      { kind: "copyClient", where: "SSO > Client ID, Client Secret" },
    ],
    docs: "https://developers.onelogin.com/openid-connect",
  },
  // https://jumpcloud.com/support/sso-with-oidc (Custom application, Redirect URIs, Client Secret Basic,
  // Activate shows the secret once, issuer https://oauth.id.jumpcloud.com/)
  {
    id: "jumpcloud", protocol: "oidc", group: "cloud", name: "JumpCloud", blurb: "signInPresets.blurbJumpCloud",
    issuer: null, fixedIssuer: "https://oauth.id.jumpcloud.com/",
    steps: [
      { kind: "open", path: "Access > SSO Applications > Add New Application > Custom Application" },
      { kind: "choose", field: "Protocol", value: "OIDC" },
      { kind: "pasteRedirect", field: "Redirect URIs" },
      { kind: "choose", field: "Client Authentication Type", value: "Client Secret Basic" },
      { kind: "set", field: "Standard Scopes", value: "Email, Profile" },
      { kind: "copyClient", where: "Activate (the secret is shown once)" },
    ],
    docs: "https://jumpcloud.com/support/sso-with-oidc",
  },
  // https://docs.goauthentik.io/add-secure-apps/providers/oauth2/create-oauth2-provider/
  // https://docs.goauthentik.io/add-secure-apps/providers/oauth2/ (issuer per application slug, trailing
  // slash, Redirect URIs, Signing Key gives RS256 + JWKS)
  // https://docs.goauthentik.io/add-secure-apps/providers/oauth2/verify-email-address/ (email_verified is
  // false by default since 2025.10)
  {
    id: "authentik", protocol: "oidc", group: "selfHosted", name: "Authentik", blurb: "signInPresets.blurbAuthentik",
    issuer: {
      label: "signInPresets.fieldIssuer", hint: "signInPresets.hintAuthentikIssuer",
      placeholder: "https://auth.example.com/application/o/your-app/",
      shape: "https://<authentik>/application/o/<application-slug>/", normalize: normalizeAuthentik,
    },
    steps: [
      { kind: "open", path: "Admin interface > Applications > Applications > New Application" },
      { kind: "choose", field: "Provider Type", value: "OAuth2/OpenID Provider" },
      { kind: "choose", field: "Client type", value: "Confidential" },
      { kind: "pasteRedirect", field: "Redirect URIs" },
      { kind: "set", field: "Signing Key", value: "authentik Self-signed Certificate" },
      { kind: "copyClient", where: "Applications > Providers > (this provider)" },
      { kind: "note", key: "signInPresets.noteAuthentikEmail" },
    ],
    docs: "https://docs.goauthentik.io/add-secure-apps/providers/oauth2/create-oauth2-provider/",
  },
  // https://www.keycloak.org/docs/latest/server_admin/index.html (realm discovery URL; Client
  // authentication ON makes a client confidential). The groups claim needs a Group Membership mapper.
  {
    id: "keycloak", protocol: "oidc", group: "selfHosted", name: "Keycloak", blurb: "signInPresets.blurbKeycloak",
    issuer: {
      label: "signInPresets.fieldIssuer", hint: "signInPresets.hintKeycloakIssuer",
      placeholder: "https://keycloak.example.com/realms/example",
      shape: "https://<keycloak>/realms/<realm>", normalize: normalizeKeycloak,
    },
    steps: [
      { kind: "open", path: "Clients > Create client" },
      { kind: "choose", field: "Client type", value: "OpenID Connect" },
      { kind: "set", field: "Client authentication", value: "On" },
      { kind: "pasteRedirect", field: "Valid redirect URIs" },
      { kind: "copyClient", where: "Credentials > Client Secret" },
      { kind: "note", key: "signInPresets.noteKeycloakGroups" },
    ],
    docs: "https://www.keycloak.org/docs/latest/server_admin/index.html#_oidc_clients",
  },
  // https://www.authelia.com/integration/openid-connect/introduction/ (issuer = root URL)
  // https://www.authelia.com/configuration/identity-providers/openid-connect/clients/ (YAML client)
  {
    id: "authelia", protocol: "oidc", group: "selfHosted", name: "Authelia", blurb: "signInPresets.blurbAuthelia",
    issuer: {
      label: "signInPresets.fieldIssuer", hint: "signInPresets.hintAutheliaIssuer",
      placeholder: "https://auth.example.com", shape: "https://<authelia>", normalize: normalizeAuthelia,
    },
    steps: [{ kind: "autheliaYaml" }, { kind: "note", key: "signInPresets.noteAutheliaSecret" }],
    docs: "https://www.authelia.com/configuration/identity-providers/openid-connect/clients/",
  },
  {
    id: "custom-oidc", protocol: "oidc", group: "custom", name: "OIDC", blurb: "signInPresets.blurbCustomOidc",
    issuer: {
      label: "signInPresets.fieldIssuer", hint: "signInPresets.hintCustomIssuer",
      placeholder: "https://idp.example.com", shape: "https://<issuer>", normalize: normalizeCustomIssuer,
    },
    steps: [
      { kind: "note", key: "signInPresets.noteCustomOidcApp" },
      { kind: "pasteRedirect", field: "Redirect URI" },
      { kind: "copyClient", where: "Client ID, Client secret" },
    ],
    docs: "https://openid.net/specs/openid-connect-discovery-1_0.html",
  },

  // ── SAML (one configuration per workspace) ──────────────────────────────────────────────
  // https://help.okta.com/en-us/content/topics/apps/apps_app_integration_wizard_saml.htm
  {
    id: "okta-saml", protocol: "saml", group: "cloud", name: "Okta", blurb: "signInPresets.blurbSaml",
    steps: [
      { kind: "open", path: "Admin Console > Applications > Applications > Create App Integration > SAML 2.0" },
      { kind: "pasteAcs", field: "Single sign-on URL" },
      { kind: "pasteEntity", field: "Audience URI (SP Entity ID)" },
      { kind: "choose", field: "Name ID format", value: "EmailAddress" },
    ],
    metadataHint: "signInPresets.metaOkta", metadataPlaceholder: "https://example.okta.com/app/.../sso/saml/metadata",
    docs: "https://help.okta.com/en-us/content/topics/apps/apps_app_integration_wizard_saml.htm",
  },
  // https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/add-application-portal-setup-sso
  {
    id: "entra-saml", protocol: "saml", group: "cloud", name: "Microsoft Entra ID", blurb: "signInPresets.blurbSaml",
    steps: [
      { kind: "open", path: "Enterprise applications > New application > Create your own application" },
      { kind: "open", path: "Single sign-on > SAML > Basic SAML Configuration > Edit" },
      { kind: "pasteEntity", field: "Identifier (Entity ID)" },
      { kind: "pasteAcs", field: "Reply URL (Assertion Consumer Service URL)" },
    ],
    metadataHint: "signInPresets.metaEntra",
    metadataPlaceholder: "https://login.microsoftonline.com/<tenant>/federationmetadata/2007-06/federationmetadata.xml?appid=...",
    docs: "https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/add-application-portal-setup-sso",
  },
  // https://knowledge.workspace.google.com/admin/apps/set-up-your-own-custom-saml-app
  {
    id: "google-saml", protocol: "saml", group: "cloud", name: "Google Workspace", blurb: "signInPresets.blurbSaml",
    steps: [
      { kind: "open", path: "Admin console > Apps > Web and mobile apps > Add app > Add custom SAML app" },
      { kind: "note", key: "signInPresets.noteGoogleSamlMetadata" },
      { kind: "pasteAcs", field: "ACS URL" },
      { kind: "pasteEntity", field: "Entity ID" },
      { kind: "choose", field: "Name ID format", value: "EMAIL" },
    ],
    metadataHint: "signInPresets.metaGoogle", metadataPlaceholder: "<?xml ... (IdP metadata)",
    docs: "https://knowledge.workspace.google.com/admin/apps/set-up-your-own-custom-saml-app",
  },
  // Field names follow OneLogin's "SAML Custom Connector (Advanced)", as described in integrator guides.
  {
    id: "onelogin-saml", protocol: "saml", group: "cloud", name: "OneLogin", blurb: "signInPresets.blurbSaml",
    steps: [
      { kind: "open", path: "Applications > Add App > SAML Custom Connector (Advanced)" },
      { kind: "pasteEntity", field: "Audience (EntityID)" },
      { kind: "pasteAcs", field: "ACS (Consumer) URL, Recipient" },
      { kind: "set", field: "ACS (Consumer) URL Validator", value: ".*" },
    ],
    metadataHint: "signInPresets.metaOneLogin", metadataPlaceholder: "https://example.onelogin.com/saml/metadata/...",
    docs: "https://support.oneidentity.com/onelogin/kb/4266907/saml-custom-connector-advanced-",
  },
  // Field names follow JumpCloud's SAML connector field reference.
  {
    id: "jumpcloud-saml", protocol: "saml", group: "cloud", name: "JumpCloud", blurb: "signInPresets.blurbSaml",
    steps: [
      { kind: "open", path: "Access > SSO Applications > Add New Application > Custom Application > SAML" },
      { kind: "pasteEntity", field: "SP Entity ID" },
      { kind: "pasteAcs", field: "ACS URLs" },
      { kind: "note", key: "signInPresets.noteJumpCloudGroup" },
    ],
    metadataHint: "signInPresets.metaJumpCloud", metadataPlaceholder: "https://sso.jumpcloud.com/saml2/...",
    docs: "https://jumpcloud.com/support/sso-using-custom-saml-application-connectors",
  },
  // https://docs.goauthentik.io/add-secure-apps/providers/saml/ (metadata URL per application slug)
  {
    id: "authentik-saml", protocol: "saml", group: "selfHosted", name: "Authentik", blurb: "signInPresets.blurbSaml",
    steps: [
      { kind: "open", path: "Admin interface > Applications > Applications > New Application" },
      { kind: "choose", field: "Provider Type", value: "SAML Provider" },
      { kind: "pasteAcs", field: "ACS URL" },
      { kind: "pasteEntity", field: "Audience" },
      { kind: "choose", field: "Service Provider Binding", value: "Post" },
      { kind: "set", field: "Signing Certificate", value: "authentik Self-signed Certificate" },
    ],
    metadataHint: "signInPresets.metaAuthentik",
    metadataPlaceholder: "https://auth.example.com/application/saml/<application-slug>/metadata/",
    docs: "https://docs.goauthentik.io/add-secure-apps/providers/saml/create-saml-provider/",
  },
  // https://www.keycloak.org/docs/latest/server_admin/index.html (SAML descriptor per realm)
  {
    id: "keycloak-saml", protocol: "saml", group: "selfHosted", name: "Keycloak", blurb: "signInPresets.blurbSaml",
    steps: [
      { kind: "open", path: "Clients > Create client" },
      { kind: "choose", field: "Client type", value: "SAML" },
      { kind: "pasteEntity", field: "Client ID" },
      { kind: "pasteAcs", field: "Master SAML Processing URL" },
      { kind: "set", field: "Keys > Client signature required", value: "Off" },
    ],
    metadataHint: "signInPresets.metaKeycloak",
    metadataPlaceholder: "https://keycloak.example.com/realms/<realm>/protocol/saml/descriptor",
    docs: "https://www.keycloak.org/docs/latest/server_admin/index.html#_client-saml-configuration",
  },
  {
    id: "custom-saml", protocol: "saml", group: "custom", name: "SAML", blurb: "signInPresets.blurbCustomSaml",
    steps: [
      { kind: "note", key: "signInPresets.noteCustomSamlApp" },
      { kind: "pasteAcs", field: "ACS URL" },
      { kind: "pasteEntity", field: "SP Entity ID / Audience" },
    ],
    metadataHint: "signInPresets.metaCustom", metadataPlaceholder: "https://idp.example.com/metadata",
    docs: "https://docs.oasis-open.org/security/saml/v2.0/saml-metadata-2.0-os.pdf",
  },
];

/** The named SAML providers, as picker options (the generic one is the picker's own first entry). */
export function namedSamlPresets(): { value: string; label: string }[] {
  return PRESETS.filter((p) => p.protocol === "saml" && p.group !== "custom").map((p) => ({ value: p.id, label: p.name }));
}

export function presetById(id: string | null | undefined): Preset | undefined {
  return id ? PRESETS.find((p) => p.id === id) : undefined;
}

/** The issuer a preset would create, from what was typed. null when it does not fit (the error case). */
export function issuerFor(p: OidcPreset, raw: string): string | null {
  if (p.fixedIssuer) return p.fixedIssuer;
  if (!p.issuer) return null;
  return p.issuer.normalize(raw);
}

/** The Authelia client block, ready to paste. The secret is a placeholder: Authelia stores a digest. */
export function autheliaClientYaml(redirectUri: string, product: string): string {
  const id = product.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "wiki";
  return [
    "identity_providers:",
    "  oidc:",
    "    clients:",
    `      - client_id: '${id}'`,
    `        client_name: '${product.replace(/'/g, "''")}'`,
    "        client_secret: '$pbkdf2-sha512$...'",
    "        public: false",
    "        authorization_policy: 'two_factor'",
    "        redirect_uris:",
    `          - '${redirectUri}'`,
    "        scopes: ['openid', 'profile', 'email', 'groups']",
    "        token_endpoint_auth_method: 'client_secret_basic'",
  ].join("\n");
}
