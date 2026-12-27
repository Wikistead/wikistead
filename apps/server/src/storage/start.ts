// Prepares the file bucket at boot without making the boot depend on it: pages are in Postgres, so a server
// whose file storage is down still serves and edits them.
import { captureError } from '@wikistead/hooks'
import type { StorageDriver } from './driver.js'
import { withDeadline } from '../with-deadline.js'

const STARTUP_WAIT_MS = 10_000
const RETRY_MS = 30_000

export async function startStorage(
  driver: Pick<StorageDriver, 'ensureBucket'>,
  log: { error(obj: object, msg: string): void; info(msg: string): void },
  { waitMs = STARTUP_WAIT_MS, retryMs = RETRY_MS } = {},
): Promise<void> {
  const attempt = () => withDeadline(driver.ensureBucket(), waitMs)
  const retry = () => {
    const timer = setTimeout(() => {
      attempt().then(() => log.info('file storage is ready'), retry)
    }, retryMs)
    timer.unref?.()
  }
  try {
    await attempt()
  } catch (err) {
    // Reported once. The retries are quiet.
    captureError(err, { worker: 'storage' })
    log.error({ err }, 'file storage is not ready; starting without it (check the S3_* settings if this is a new install)')
    retry()
  }
}
