// createS3ObjectReader against the test S3: a missing key is null, while an unreachable store or
// refused credentials throw, so callers can tell "no object" from "unreadable".
import { describe, it, expect } from 'vitest'
import { createS3ObjectReader } from '../storage/object-reader.js'
import { LogicalStorageDriver } from '../storage/index.js'

const source = {
  endpoint: process.env.S3_ENDPOINT!,
  bucket: process.env.S3_BUCKET!,
  accessKeyId: process.env.S3_ACCESS_KEY!,
  secretAccessKey: process.env.S3_SECRET_KEY!,
  region: process.env.S3_REGION ?? 'us-east-1',
  forcePathStyle: true,
}

describe('createS3ObjectReader', () => {
  it('reads an existing object byte for byte, and returns null for a missing key', async () => {
    const storage = new LogicalStorageDriver()
    await storage.ensureBucket()
    const key = `lease-probe/${Date.now()}.json`
    await storage.putObject(key, new TextEncoder().encode('{"site":"home"}'), 'application/json')
    try {
      const read = createS3ObjectReader(source)
      expect(new TextDecoder().decode((await read(key))!)).toBe('{"site":"home"}')
      expect(await read(`lease-probe/definitely-not-${Date.now()}.json`)).toBeNull()
    } finally { await storage.deleteObject(key).catch(() => {}) }
  })

  it('an unreachable store throws', async () => {
    const read = createS3ObjectReader({ ...source, endpoint: 'http://127.0.0.1:1' })
    await expect(read('any.json')).rejects.toBeTruthy()
  })

  it('refused credentials throw', async () => {
    const read = createS3ObjectReader({ ...source, secretAccessKey: 'not-the-secret' })
    await expect(read('any.json')).rejects.toBeTruthy()
  })
})
