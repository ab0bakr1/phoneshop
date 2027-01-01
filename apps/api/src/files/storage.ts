import { GetObjectCommand, PutObjectCommand, DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Keys are server-generated UUIDs, never user input. */
export interface FileStorage {
  put(key: string, data: Buffer, mimeType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** Only for an upload that was never recorded. */
  discard(key: string): Promise<void>;
}
export const FILE_STORAGE = Symbol('FILE_STORAGE');

export function createStorage(env = process.env): FileStorage {
  if (env.FILES_DRIVER !== 's3') {
    const dir = env.FILES_DIR ?? join(process.cwd(), 'var', 'files');
    return {
      put: async (key, data) => { await mkdir(dir, { recursive: true }); await writeFile(join(dir, key), data, { flag: 'wx' }); },
      get: (key) => readFile(join(dir, key)),
      discard: (key) => rm(join(dir, key), { force: true }),
    };
  }
  const Bucket = env.S3_BUCKET;
  if (!Bucket) throw new Error('S3_BUCKET is required when FILES_DRIVER=s3');
  // Credentials come from the standard AWS_* variables. S3_ENDPOINT is for R2 or MinIO.
  const s3 = new S3Client({ region: env.S3_REGION ?? 'auto', endpoint: env.S3_ENDPOINT || undefined, forcePathStyle: !!env.S3_ENDPOINT });
  return {
    put: async (Key, Body, ContentType) => { await s3.send(new PutObjectCommand({ Bucket, Key, Body, ContentType })); },
    get: async (Key) => Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket, Key }))).Body!.transformToByteArray()),
    discard: async (Key) => { await s3.send(new DeleteObjectCommand({ Bucket, Key })); },
  };
}
