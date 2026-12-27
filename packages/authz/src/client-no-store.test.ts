import { describe, it, expect, afterEach, vi } from 'vitest'
import { fgaClient, resetResolvedFgaForTests } from './client.js'

afterEach(() => { vi.unstubAllEnvs(); resetResolvedFgaForTests() })

describe('the shared client with no store resolved', () => {
  it('says what is missing instead of calling OpenFGA', async () => {
    vi.stubEnv('OPENFGA_STORE_ID', '')
    resetResolvedFgaForTests()
    await expect(fgaClient.read({})).rejects.toThrow(/no OpenFGA store has been resolved.*runStoreCommand/)
    await expect(fgaClient.write({ deletes: [] })).rejects.toThrow(/no OpenFGA store/)
  })
})
