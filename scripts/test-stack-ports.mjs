// Ports and environment of the local test stacks. The defaults match docker-compose.server-test.yml,
// docker-compose.e2e.yml, .env.server-test and .env.e2e.

const SERVER_TEST = Object.freeze({
  project: "wikistead-server-test",
  pg: 5434,
  valkey: 6381,
  fgaHttp: 8092,
  fgaGrpc: 8093,
  meili: 7702,
  s3: 9003,
  smtp: 1027,
  mailpit: 8027,
});

const E2E = Object.freeze({
  project: "wikistead-e2e",
  // middleware
  pg: 5433,
  valkey: 6380,
  fgaHttp: 8090,
  fgaGrpc: 8091,
  meili: 7701,
  s3: 9002,
  smtp: 1026,
  mailpit: 8026,
  // app processes
  server: 4010,
  collab: 4110,
  web: 5180,
  webReal: 5181,
  issuer: 4444,
});

/** The server-test stack's ports and compose project name. */
export function serverTestPorts() {
  return { ...SERVER_TEST };
}

/** The e2e stack's ports and compose project name. */
export function e2ePorts() {
  return { ...E2E };
}

// The env docker-compose.server-test.yml interpolates. Its `${VAR:-default}` fallbacks keep a bare
// `docker compose -f …` on the default ports.
export function serverTestComposeEnv(p = serverTestPorts()) {
  return {
    COMPOSE_PROJECT_NAME: p.project,
    SRVTEST_PG_PORT: String(p.pg),
    SRVTEST_VALKEY_PORT: String(p.valkey),
    SRVTEST_FGA_HTTP_PORT: String(p.fgaHttp),
    SRVTEST_FGA_GRPC_PORT: String(p.fgaGrpc),
    SRVTEST_MEILI_PORT: String(p.meili),
    SRVTEST_S3_PORT: String(p.s3),
    SRVTEST_SMTP_PORT: String(p.smtp),
    SRVTEST_MAILPIT_PORT: String(p.mailpit),
  };
}

// The env docker-compose.e2e.yml interpolates. The S3 CORS origin must match the stack's web port,
// or browser direct uploads fail.
export function e2eComposeEnv(p = e2ePorts()) {
  return {
    COMPOSE_PROJECT_NAME: p.project,
    E2E_PG_PORT: String(p.pg),
    E2E_VALKEY_PORT: String(p.valkey),
    E2E_FGA_HTTP_PORT: String(p.fgaHttp),
    E2E_FGA_GRPC_PORT: String(p.fgaGrpc),
    E2E_MEILI_PORT: String(p.meili),
    E2E_S3_PORT: String(p.s3),
    E2E_SMTP_PORT: String(p.smtp),
    E2E_MAILPIT_PORT: String(p.mailpit),
    E2E_WEB_ORIGIN: `http://dev.localhost:${p.web}`,
  };
}

// Connection URLs and app ports of the e2e stack, injected into every child process. Real env vars
// beat --env-file in Node. With the default ports they equal the static .env.e2e values.
export function e2eStackEnv(p = e2ePorts()) {
  return {
    DATABASE_URL: `postgres://app:app@localhost:${p.pg}/app`,
    DATABASE_ADMIN_URL: `postgres://postgres:postgres@localhost:${p.pg}/app`,
    VALKEY_URL: `redis://localhost:${p.valkey}`,
    OPENFGA_API_URL: `http://localhost:${p.fgaHttp}`,
    MEILI_HOST: `http://localhost:${p.meili}`,
    S3_ENDPOINT: `http://localhost:${p.s3}`,
    SMTP_PORT: String(p.smtp),
    SERVER_PORT: String(p.server),
    COLLAB_PORT: String(p.collab),
    WEB_PORT: String(p.web),
    // composeStep prefixes the tenant slug, so `dev` becomes `http://dev.localhost:${p.web}`. Without
    // it, tenantBaseUrl() is null for e2e tenants and reset/invite links are not sent.
    WKS_PUBLIC_BASE_URL: `http://localhost:${p.web}`,
  };
}
