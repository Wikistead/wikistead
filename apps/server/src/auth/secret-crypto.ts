// At-rest encryption for tenant OIDC client secrets: AES-256-GCM with a 32-byte base64 key from
// OIDC_SECRET_ENC_KEY. The key is checked at boot, and the server refuses to start without a valid one.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const KEY_ENV = 'OIDC_SECRET_ENC_KEY'
const IV_LEN = 12
const TAG_LEN = 16

function loadKey(): Buffer {
  const raw = process.env[KEY_ENV]
  if (!raw) {
    throw new Error(`${KEY_ENV} is not set — refusing to start (would risk plaintext OIDC secret storage)`)
  }
  const key = Buffer.from(raw, 'base64')
  if (key.length !== 32) {
    throw new Error(`${KEY_ENV} must decode to 32 bytes (base64 AES-256 key); got ${key.length}`)
  }
  return key
}

// Call once at startup so a missing or short key fails the deploy.
export function assertSecretKey(): void {
  loadKey()
}

// Secret values committed in this repository's fixtures (.env.e2e, .env.server-test, .env.example).
// They are valid-looking, so production must refuse them explicitly. A test checks this table against
// the fixture files.
export const PUBLISHED_FIXTURE_SECRETS: Readonly<Record<string, readonly string[]>> = {
  OIDC_SECRET_ENC_KEY: ['7yMsXpBHk5/8edVzkeyWcjhYQTyj7EZDAd3Mz6KQHFo='],
  GUEST_TOKEN_SECRET: ['e2e_guest_secret', 'server_test_guest_secret', 'dev_guest_secret_change_me'],
  MEILI_MASTER_KEY: ['dev_master_key_change_me'],
  // The S3 fixture identity from infra/seaweedfs/s3.json and .env.example.
  S3_ACCESS_KEY: ['wksadmin'],
  S3_SECRET_KEY: ['wksadmin'],
}

// Refuse to start in production with a published secret. Dev and test environments use these values,
// so only NODE_ENV=production is checked.
export function assertNoPublishedSecretsInProduction(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return
  for (const [name, published] of Object.entries(PUBLISHED_FIXTURE_SECRETS)) {
    const value = env[name]
    if (value && published.includes(value)) {
      throw new Error(
        `${name} is set to a development key published in the compose and env files; ` +
        'generate a fresh secret for production (refusing to start)',
      )
    }
  }
}

// Returns base64(iv || ciphertext || tag). Store it in a text column named `*_enc`: the boot check in
// db/encryption-key-guard.ts finds stored secrets by that name.
export function encryptSecret(plaintext: string): string {
  const key = loadKey()
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, ct, tag]).toString('base64')
}

export function decryptSecret(enc: string): string {
  const key = loadKey()
  const buf = Buffer.from(enc, 'base64')
  const iv = buf.subarray(0, IV_LEN)
  const tag = buf.subarray(buf.length - TAG_LEN)
  const ct = buf.subarray(IV_LEN, buf.length - TAG_LEN)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
}
