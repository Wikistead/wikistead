import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'

// Read one object from any S3-compatible bucket with its own credentials, apart from the S3_* storage
// driver.
export interface ObjectSource {
  endpoint: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  region?: string
  forcePathStyle?: boolean
}

/** A reader for one key: the object's bytes, or null when the key does not exist. Any other failure throws. Aborting `signal` drops the request. */
export function createS3ObjectReader(source: ObjectSource): (key: string, signal?: AbortSignal) => Promise<Uint8Array | null> {
  const client = new S3Client({
    endpoint: source.endpoint,
    region: source.region ?? 'auto',
    credentials: { accessKeyId: source.accessKeyId, secretAccessKey: source.secretAccessKey },
    forcePathStyle: source.forcePathStyle ?? true,
  })
  return async (key, signal) => {
    try {
      const res = await client.send(new GetObjectCommand({ Bucket: source.bucket, Key: key }), { abortSignal: signal })
      return (await res.Body?.transformToByteArray()) ?? new Uint8Array()
    } catch (e) {
      const err = e as { name?: string; $metadata?: { httpStatusCode?: number } }
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return null
      throw e
    }
  }
}
