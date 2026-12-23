// The secrets committed in the repository's test fixtures must be refused in production.
// Dev and the test stacks run on exactly those values.
import { describe, it, expect } from 'vitest'
import { randomBytes } from 'node:crypto'
import { assertNoPublishedSecretsInProduction, PUBLISHED_FIXTURE_SECRETS } from '../auth/secret-crypto.js'

describe('production refuses published secrets while dev and test stacks still boot', () => {
  const publishedKey = PUBLISHED_FIXTURE_SECRETS['OIDC_SECRET_ENC_KEY']![0]!

  it('refuses a published value in production for every guarded variable', () => {
    for (const [name, values] of Object.entries(PUBLISHED_FIXTURE_SECRETS)) {
      for (const v of values) {
        expect(() => assertNoPublishedSecretsInProduction({ NODE_ENV: 'production', [name]: v } as NodeJS.ProcessEnv),
          `${name}=${v} booted production`).toThrowError(/published/)
      }
    }
  })

  it('boots in production with a fresh key', () => {
    const fresh = randomBytes(32).toString('base64')
    expect(() => assertNoPublishedSecretsInProduction(
      { NODE_ENV: 'production', OIDC_SECRET_ENC_KEY: fresh } as NodeJS.ProcessEnv)).not.toThrow()
  })

  it('boots in dev and test with the published values', () => {
    for (const nodeEnv of ['development', 'test', undefined]) {
      expect(() => assertNoPublishedSecretsInProduction(
        { NODE_ENV: nodeEnv, OIDC_SECRET_ENC_KEY: publishedKey } as NodeJS.ProcessEnv)).not.toThrow()
    }
  })
})
