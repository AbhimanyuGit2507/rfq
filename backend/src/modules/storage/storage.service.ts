import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { Injectable } from '@nestjs/common';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getConfig } from '../../common/config.js';

/** Every key of a tenant starts with one of these and the tenant id. Deleting a workspace relies on it. */
export const TENANT_FOLDERS = ['raw', 'att', 'html', 'scans', 'imports', 'llm', 'quotes', 'documents', 'exports'] as const;

@Injectable()
export class StorageService {
  private readonly s3: S3Client;
  private readonly bucket: string;

  constructor() {
    const cfg = getConfig();
    this.bucket = cfg.S3_BUCKET;
    this.s3 = new S3Client({
      endpoint: cfg.S3_ENDPOINT,
      region: cfg.S3_REGION,
      forcePathStyle: true, // compatible with MinIO & R2/S3
      // The SDK default signs the CRC32 of an empty body into presigned PUT URLs,
      // so storage rejects every real upload made with one.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: {
        accessKeyId: cfg.S3_ACCESS_KEY,
        secretAccessKey: cfg.S3_SECRET_KEY,
      },
    });
  }

  async putObject(key: string, body: Buffer | string, contentType: string): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  /** Throws when the bucket does not answer. */
  async check(): Promise<void> {
    await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }

  async sizeOf(key: string): Promise<number> {
    const res = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    return res.ContentLength ?? 0;
  }

  async getObjectBuffer(key: string): Promise<Buffer> {
    const res = await this.s3.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
    const bytes = await res.Body?.transformToByteArray();
    if (!bytes) {
      throw new Error(`Empty object body for key ${key}`);
    }
    return Buffer.from(bytes);
  }

  async deleteObject(key: string): Promise<void> {
    await this.s3.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }

  /** Uploads a file without holding it in memory. */
  async putFile(key: string, path: string, contentType: string): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: createReadStream(path),
        ContentLength: (await stat(path)).size,
        ContentType: contentType,
      }),
    );
  }

  /** The object as a stream, or null when there is no such object. */
  async getObjectStream(key: string): Promise<Readable | null> {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return (res.Body as Readable | undefined) ?? null;
    } catch (err) {
      if (err instanceof NoSuchKey) return null;
      throw err;
    }
  }

  /** Removes everything stored for a tenant, older versions included when the bucket keeps them. */
  async deleteTenantObjects(tenantId: string): Promise<number> {
    if (!/^[0-9a-f-]{36}$/.test(tenantId)) throw new Error('Not a tenant id');
    let removed = 0;
    for (const folder of TENANT_FOLDERS) {
      const Prefix = `${folder}/${tenantId}/`;
      for (;;) {
        // The first page again each time: what it listed is gone by then.
        const page = await this.s3.send(new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix, MaxKeys: 1000 })).catch((err: unknown) => {
          // Some S3-compatible stores have no versions.
          if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 501) return null;
          throw err;
        });
        const found = page
          ? [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].map((o) => ({ Key: o.Key!, VersionId: o.VersionId }))
          : ((await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix }))).Contents ?? []).map((o) => ({ Key: o.Key! }));
        if (found.length === 0) break;
        const res = await this.s3.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: found.slice(0, 1000), Quiet: true } }));
        if (res.Errors?.length) throw new Error(`Storage kept ${res.Errors.length} objects under ${folder}: ${res.Errors[0]?.Code}`);
        removed += Math.min(found.length, 1000);
      }
    }
    return removed;
  }

  /** What was stored under a prefix in a stretch of time. */
  async listBetween(prefix: string, from: Date, to: Date): Promise<string[]> {
    const keys: string[] = [];
    let next: string | undefined;
    do {
      const page = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: next }));
      for (const o of page.Contents ?? []) if (o.LastModified && o.LastModified >= from && o.LastModified < to) keys.push(o.Key!);
      next = page.NextContinuationToken;
    } while (next);
    return keys;
  }

  /** Deletes what was stored under a prefix before a date. */
  async deleteOlderThan(prefix: string, before: Date): Promise<number> {
    let removed = 0;
    let next: string | undefined;
    do {
      const page = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: next }));
      const old = (page.Contents ?? []).filter((o) => o.LastModified && o.LastModified < before).map((o) => ({ Key: o.Key! }));
      if (old.length > 0) {
        const res = await this.s3.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: old, Quiet: true } }));
        if (res.Errors?.length) throw new Error(`Storage kept ${res.Errors.length} objects under ${prefix}: ${res.Errors[0]?.Code}`);
        removed += old.length;
      }
      next = page.NextContinuationToken;
    } while (next);
    return removed;
  }

  /** With `as`, the browser saves the file under that name and never opens it as a page. */
  async getPresignedGetUrl(key: string, expiresInSec = 900, as?: string): Promise<string> {
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(as === undefined
          ? {}
          : {
              ResponseContentType: 'application/octet-stream',
              ResponseContentDisposition: `attachment; filename="${as.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(as)}`,
            }),
      }),
      { expiresIn: expiresInSec },
    );
  }

  async getPresignedPutUrl(key: string, contentType: string, expiresInSec = 900): Promise<string> {
    return getSignedUrl(
      this.s3,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      }),
      { expiresIn: expiresInSec },
    );
  }
}

