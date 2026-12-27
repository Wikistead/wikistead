import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  CopyObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

import { SpanKind } from '@opentelemetry/api'
import { withSpan } from '../telemetry/tracing.js'
import { readBoolEnv } from '../env-bool.js'

export interface StorageDriver {
  // Idempotent: create the bucket if it does not exist. Called at app startup.
  ensureBucket(): Promise<void>
  // Presigned PUT URL for direct client upload. `contentLength`, when given, is signed into the URL so
  // storage refuses an upload of any other size.
  presignPut(key: string, opts: { contentType: string; ttlSeconds: number; contentLength?: number }): Promise<string>
  // Server-side write for small assets the server must validate before storing (e.g. the tenant logo).
  // Callers must have validated size and content type.
  putObject(key: string, bytes: Uint8Array, contentType: string): Promise<void>
  // Presigned GET URL, returned as JSON instead of a redirect so it stays out of history, Referer and
  // logs. `disposition` signs a Content-Disposition override so the browser downloads the file.
  // `nosniff` cannot be signed, which is why inline-viewable files go through the proxy route instead.
  presignGet(key: string, opts: { ttlSeconds: number; disposition?: { type: 'attachment' | 'inline'; filename: string } }): Promise<string>
  // Delete an object. No-op (does not throw) if the object does not exist.
  deleteObject(key: string): Promise<void>
  // Return the actual size of an uploaded object from S3 metadata.
  // Used at confirm time to set size_bytes without trusting the client.
  // Throws if the object does not exist (client has not uploaded yet).
  headObject(key: string): Promise<{ sizeBytes: number }>
  // Reads only the leading bytes (Range GET) for magic-byte sniffing. Same auth caveat as getObject.
  getObjectHead(key: string, maxBytes: number): Promise<Uint8Array>
  // Reads raw object bytes with no authorization check: the caller must already have authorized access
  // to the resource the key belongs to. Never pass a user-supplied key straight through.
  getObject(key: string): Promise<Uint8Array>
  // Lists every key under a prefix. Internal use (GC) only, with no authorization check.
  listObjects(prefix: string): Promise<string[]>
  // Server-side copy within the bucket, without reading the bytes through the server. No authorization
  // check: the caller must already have authorized access to the source key's resource.
  copyObject(fromKey: string, toKey: string): Promise<void>
}

// Single shared bucket, with the tenant prefix embedded in every key.
// Key format: {tenantId}/pages/{pageId}/{attachmentId}/{sanitized-filename}
//
// TODO: NamespaceStorageDriver with a dedicated bucket and credentials for namespace-isolated tenants.
export class LogicalStorageDriver implements StorageDriver {
  private readonly s3: S3Client
  /**
   * The client used only to sign URLs the browser will open. SigV4 signs the Host header, so when the
   * browser reaches the store at a different address than the server (e.g. `seaweedfs:8333` inside
   * containers), URLs must be signed for the public endpoint. Unset, it is the same client.
   */
  private readonly signer: S3Client
  private readonly bucket: string

  /** `opts.bucket` names a bucket other than `S3_BUCKET` (e.g. the erasure journal's own bucket). The credentials and endpoint are the same. */
  constructor(opts: { bucket?: string } = {}) {
    const common = {
      region: process.env.S3_REGION ?? 'us-east-1',
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY!,
        secretAccessKey: process.env.S3_SECRET_KEY!,
      },
      forcePathStyle: readBoolEnv('S3_FORCE_PATH_STYLE', process.env.S3_FORCE_PATH_STYLE),
    }
    this.s3 = new S3Client({ ...common, endpoint: process.env.S3_ENDPOINT })
    const publicEndpoint = process.env.S3_PUBLIC_ENDPOINT
    this.signer = publicEndpoint ? new S3Client({ ...common, endpoint: publicEndpoint }) : this.s3
    this.bucket = opts.bucket ?? process.env.S3_BUCKET!
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }))
    } catch {
      await this.s3.send(new CreateBucketCommand({ Bucket: this.bucket }))
    }
  }

  async presignPut(key: string, opts: { contentType: string; ttlSeconds: number; contentLength?: number }): Promise<string> {
    return getSignedUrl(
      this.signer,
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: opts.contentType, ...(opts.contentLength !== undefined ? { ContentLength: opts.contentLength } : {}) }),
      // ContentLength makes the presigner sign `content-length`, so a PUT of any other size gets a 403.
      { expiresIn: opts.ttlSeconds },
    )
  }

  // One span per object-store round-trip (presigning is local, so no span). Keys are not recorded,
  // since they name a tenant and a page.
  async putObject(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    await withSpan('storage.put_object', { 'storage.bytes': bytes.byteLength }, () =>
      this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentType: contentType })), SpanKind.CLIENT)
  }

  async presignGet(key: string, opts: { ttlSeconds: number; disposition?: { type: 'attachment' | 'inline'; filename: string } }): Promise<string> {
    return getSignedUrl(
      this.signer,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(opts.disposition
          ? { ResponseContentDisposition: `${opts.disposition.type}; filename*=UTF-8''${encodeURIComponent(opts.disposition.filename)}` }
          : {}),
      }),
      { expiresIn: opts.ttlSeconds },
    )
  }

  async deleteObject(key: string): Promise<void> {
    // DeleteObject is a no-op (not an error) for non-existent keys.
    await withSpan('storage.delete_object', {}, () => this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })), SpanKind.CLIENT)
  }

  async headObject(key: string): Promise<{ sizeBytes: number }> {
    const result = await withSpan('storage.head_object', {}, () => this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key })), SpanKind.CLIENT)
    return { sizeBytes: result.ContentLength ?? 0 }
  }

  async getObjectHead(key: string, maxBytes: number): Promise<Uint8Array> {
    return withSpan('storage.get_object_head', { 'storage.max_bytes': maxBytes }, async () => {
      const result = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=0-${Math.max(0, maxBytes - 1)}` }))
      return result.Body!.transformToByteArray()
    }, SpanKind.CLIENT)
  }

  // Auth-bypassing raw read (see the interface note). Callers own authorization.
  async getObject(key: string): Promise<Uint8Array> {
    return withSpan('storage.get_object', {}, async () => {
      const result = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))
      return result.Body!.transformToByteArray()
    }, SpanKind.CLIENT)
  }

  async copyObject(fromKey: string, toKey: string): Promise<void> {
    // CopySource is `<bucket>/<key>`, URL-encoded per segment.
    const source = `${this.bucket}/${fromKey.split('/').map(encodeURIComponent).join('/')}`
    await withSpan('storage.copy_object', {}, () =>
      this.s3.send(new CopyObjectCommand({ Bucket: this.bucket, Key: toKey, CopySource: source })), SpanKind.CLIENT)
  }

  // Follows continuation tokens: the GC must see every object.
  async listObjects(prefix: string): Promise<string[]> {
    const keys: string[] = []
    let token: string | undefined
    do {
      const r = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }))
      for (const o of r.Contents ?? []) if (o.Key) keys.push(o.Key)
      token = r.IsTruncated ? r.NextContinuationToken : undefined
    } while (token)
    return keys
  }
}

// Build the S3 object key for an attachment.
// Tenant prefix enforces physical separation within the shared bucket.
export function makeS3Key(
  tenantId: string,
  pageId: string,
  attachmentId: string,
  filename: string,
): string {
  const safe = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200)
  return `${tenantId}/pages/${pageId}/${attachmentId}/${safe}`
}
