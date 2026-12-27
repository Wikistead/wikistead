import type { FastifyInstance } from 'fastify'
import { buildApp } from './app.js'
import { startOutboxWorker } from './search/index.js'
import { startWebhookDrainWorker } from './routes/webhooks.js'
import { startEmailDrainWorker } from './email/outbox.js'
import { startShareLinkSweepWorker } from './routes/share-links.js'
import { pool, assertRuntimeRoleOk } from './db/pool.js'
import { startCustomDomainRecheckWorker, recheckIntervalFromEnv } from './routes/custom-domains.js'
import { startTrashRetentionWorker } from './routes/pages.js'
import { startStoragePurgeOutboxWorker } from './storage/purge-outbox.js'
import { fgaClient } from '@wikistead/authz'
import { assertProductionFgaPersistent, resolveFgaForBoot } from './openfga-guard.js'
import { assertMigrationsApplied } from './db/migration-guard.js'
import { assertEncryptionKeyMatches } from './db/encryption-key-guard.js'
import { startMetricsListener } from './metrics.js'
import { startTracing } from './telemetry/tracing.js'
import { bootErrorTracking } from '@wikistead/hooks'
import { assertPlatformSubjectNamespaceConfig } from './auth/platform-subject-namespace.js'
import { assertSecurityContactConfig } from './email/security-contact.js'
import { readIntEnv } from './env-number.js'

// Server bootstrap (build, listen, background workers), shared by every entry point. Registered
// route plugins mount through getCloudModules() inside buildApp.
export async function startServer(): Promise<FastifyInstance> {
  // First, before anything that could open a span. Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
  const tracing = await startTracing(process.env)
  // Opt-in error reporting (SENTRY_DSN). Early, so boot failures below are reported too.
  await bootErrorTracking('server')
  // Flush buffered spans on SIGTERM, then re-raise the signal: a listener cancels Node's default exit,
  // and `once` has removed itself by then. The flush is capped at 3s in case the collector is down.
  if (tracing) {
    process.once('SIGTERM', () => {
      const flush = tracing.shutdown().catch(() => {})
      const bound = new Promise<void>((r) => setTimeout(r, 3000).unref())
      void Promise.race([flush, bound]).finally(() => process.kill(process.pid, 'SIGTERM'))
    })
  }
  // Fail fast: in production OpenFGA must be persistent (postgres).
  assertProductionFgaPersistent()
  // An unknown PLATFORM_OIDC_SUBJECT_NAMESPACE would refuse every account subject.
  assertPlatformSubjectNamespaceConfig()
  // SECURITY_CONTACT appears in every security notice, so a malformed value fails boot.
  assertSecurityContactConfig()
  // The runtime database role must be subject to row-level security.
  await assertRuntimeRoleOk(pool)
  // Fail fast if any shipped migration is unapplied. Runs before FGA resolution, which needs a migrated
  // table, so the error names the real cause instead of a raw 42P01.
  await assertMigrationsApplied(pool)
  // Fail fast when OIDC_SECRET_ENC_KEY is not the key the stored secrets were encrypted with.
  await assertEncryptionKeyMatches(pool)
  // Finds or creates this deployment's OpenFGA store and reconciles its model to infra/openfga/model.fga.
  await resolveFgaForBoot(process.env, pool)

  const app = await buildApp()

  // A single-workspace instance with nobody in it prints its one-time setup token, so the
  // operator can finish setup in the browser. After setup this reads one row and prints nothing.
  try {
    const { ensureSetupToken, setupAnnouncement } = await import('./setup/first-run.js')
    const token = await ensureSetupToken()
    if (token) app.log.warn(setupAnnouncement(token, process.env.WKS_PUBLIC_BASE_URL))
  } catch (err) {
    // Keep serving: `tenant:local-admin` still works without the token.
    app.log.error({ err }, 'first-run setup: could not prepare the setup token')
  }

  const port = readIntEnv('SERVER_PORT', process.env.SERVER_PORT, 4000, { min: 0 })
  app.listen({ port, host: '0.0.0.0' }).catch((e) => {
    app.log.error(e)
    process.exit(1)
  })

  // Prometheus metrics on a separate listener (see metrics.ts). Off unless METRICS_TOKEN is set.
  startMetricsListener({ token: process.env.METRICS_TOKEN, port: process.env.METRICS_PORT }, (m) => app.log.info(m)).catch((e) => {
    app.log.error(e)
    process.exit(1)
  })

  // Background workers start here and not in buildApp, so tests using inject do not spawn timers.
  // Tests call each drain function directly.
  //
  // Search reindex drain, for outbox rows the inline path does not handle (e.g. collab body edits).
  startOutboxWorker(app.searchDriver, readIntEnv('SEARCH_OUTBOX_POLL_MS', process.env.SEARCH_OUTBOX_POLL_MS, 2000, { min: 0 }), (err) => app.searchHealth.workFailed(err))
  // Watches the search engine: the `search_up` metric, the outage report, and index settings after a restart.
  app.searchHealth.startTimer()
  // Adds the owner-only marker to older personal spaces and reindexes their pages. Runs at boot and
  // hourly so failures are retried. A no-op once done.
  const { startPersonalSpaceMarkerReconcile } = await import('./personal-space-marker.js')
  startPersonalSpaceMarkerReconcile(fgaClient, app.searchDriver, (m) => app.log.info(m), (m) => app.log.warn(m))

  // Retries share-link FGA deletes that failed when a page was made private.
  startShareLinkSweepWorker(fgaClient, readIntEnv('SHARE_LINK_SWEEP_POLL_MS', process.env.SHARE_LINK_SWEEP_POLL_MS, 60000, { min: 0 }))
  // Re-checks custom domains. A domain that no longer points here must stop being used for links.
  startCustomDomainRecheckWorker(recheckIntervalFromEnv(process.env.CUSTOM_DOMAIN_RECHECK_MS))

  // Webhook delivery: signs (HMAC) and POSTs each event through the SSRF-safe client.
  startWebhookDrainWorker(fgaClient, readIntEnv('WEBHOOK_OUTBOX_POLL_MS', process.env.WEBHOOK_OUTBOX_POLL_MS, 5000, { min: 0 }))

  // Email delivery. Messages are built and authorized at send time, with per-tenant transport.
  startEmailDrainWorker({ fallback: app.email, log: (m) => app.log.info(m) }, readIntEnv('EMAIL_OUTBOX_POLL_MS', process.env.EMAIL_OUTBOX_POLL_MS, 5000, { min: 0 }))

  // Body-mention scans that could not finish at publish time.
  const { startMentionScanWorker } = await import('./mention-scan.js')
  startMentionScanWorker(fgaClient, readIntEnv('MENTION_SCAN_POLL_MS', process.env.MENTION_SCAN_POLL_MS, 5000, { min: 0 }))

  // Digest producer: hourly tick, fires at EMAIL_DIGEST_HOUR (EMAIL_DIGEST_TZ, default UTC).
  const { startDigestProducerWorker } = await import('./email/digest.js')
  startDigestProducerWorker((m) => app.log.info(m))

  // Imports too large to finish inside one request.
  const { startImportJobWorker } = await import('./import/jobs.js')
  startImportJobWorker(
    { fga: fgaClient, storage: app.storageDriver, driver: app.searchDriver },
    readIntEnv('IMPORT_JOB_POLL_MS', process.env.IMPORT_JOB_POLL_MS, 5000, { min: 0 }),
  )

  // Retries FGA tuple deletes that a member removal could not complete.
  const { startTupleOutboxWorker } = await import('./db/tuple-outbox.js')
  startTupleOutboxWorker(fgaClient, readIntEnv('TUPLE_OUTBOX_POLL_MS', process.env.TUPLE_OUTBOX_POLL_MS, 30000, { min: 0 }), (m) => app.log.info(m))

  // Permanently deletes trash entries older than TRASH_RETENTION_DAYS (30). Hourly.
  startTrashRetentionWorker(fgaClient, app.searchDriver, readIntEnv('TRASH_SWEEP_POLL_MS', process.env.TRASH_SWEEP_POLL_MS, 60 * 60 * 1000, { min: 0 }))

  // Deletes storage objects queued for purge once their grace period has passed. Tenant-less inventory
  // rows are handled by scripts/storage-purge-inventory.ts.
  startStoragePurgeOutboxWorker(app.storageDriver, readIntEnv('STORAGE_PURGE_OUTBOX_POLL_MS', process.env.STORAGE_PURGE_OUTBOX_POLL_MS, 60000, { min: 0 }), (m) => app.log.info(m))

  // Hard-deletes accounts past their deletion grace, retries unconfirmed erasures, and prunes the
  // erasure journal. Hourly.
  const { startAccountErasureWorker } = await import('./auth/account-erasure-job.js')
  startAccountErasureWorker(
    { fga: fgaClient, valkey: app.valkey, searchDriver: app.searchDriver, storage: app.storageDriver },
    readIntEnv('ACCOUNT_ERASURE_POLL_MS', process.env.ACCOUNT_ERASURE_POLL_MS, 60 * 60 * 1000, { min: 0 }),
    (m, extra) => app.log.info(extra ?? {}, m),
  )

  // Builds requested personal data exports and deletes finished ones after seven days.
  const { startDataExportWorker } = await import('./export/personal-data-job.js')
  startDataExportWorker(
    { fga: fgaClient, valkey: app.valkey, storage: app.storageDriver },
    15_000,
  )

  return app
}
