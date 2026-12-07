import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
} from '@aws-sdk/client-s3';
import { mkdir, writeFile, readFile, unlink, stat, statfs, rename, copyFile, open } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { config } from './config';
import { HttpError, need } from './errors';
const root = path.join(config.dataDir, 'media');
function localPath(key: string) {
  need(/^[a-zA-Z0-9/_-]+\.[a-z0-9]+$/.test(key), 400, '非法素材路径');
  const p = path.resolve(root, key);
  need(p.startsWith(root + path.sep), 400, '非法素材路径');
  return p;
}
let client: S3Client;
function s3() {
  return (client ??= new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY || '',
      secretAccessKey: process.env.S3_SECRET_KEY || '',
    },
  }));
}
const bucket = () => process.env.S3_BUCKET || 'zomio-media';
export async function initStorage() {
  if (config.mode === 'local') {
    await mkdir(root, { recursive: true });
    return;
  }
  try {
    await s3().send(new HeadBucketCommand({ Bucket: bucket() }));
  } catch (e) {
    if ((e as { $metadata?: { httpStatusCode: number } }).$metadata?.httpStatusCode !== 404)
      throw e;
    await s3().send(new CreateBucketCommand({ Bucket: bucket() }));
  }
}
export async function diskSpace() {
  await mkdir(config.dataDir, { recursive: true });
  const s = await statfs(config.dataDir);
  return Number(s.bavail) * Number(s.bsize);
}
export async function putObject(key: string, data: Buffer, mime: string) {
  if ((await diskSpace()) < data.length + 256 * 1024 * 1024)
    throw new HttpError(507, '磁盘剩余空间不足');
  if (config.mode === 'local') {
    const p = localPath(key);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, data, { mode: 0o600 });
  } else
    await s3().send(
      new PutObjectCommand({ Bucket: bucket(), Key: key, Body: data, ContentType: mime }),
    );
}
export async function putFile(key: string, file: string, mime: string) {
  const size = (await stat(file)).size;
  if ((await diskSpace()) < size + 256 * 1024 * 1024) throw new HttpError(507, '磁盘剩余空间不足');
  if (config.mode === 'local') {
    const p = localPath(key);
    await mkdir(path.dirname(p), { recursive: true });
    // Same volume (data/tmp → data/media): a rename is instant even for multi-GB files.
    await rename(file, p).catch(async () => {
      await copyFile(file, p);
      await unlink(file).catch(() => {});
    });
  } else
    await s3().send(
      new PutObjectCommand({
        Bucket: bucket(),
        Key: key,
        Body: createReadStream(file),
        ContentLength: size,
        ContentType: mime,
      }),
    );
}
export async function getBuffer(key: string) {
  if (config.mode === 'local') return readFile(localPath(key));
  const r = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
  return Buffer.from(await r.Body!.transformToByteArray());
}
export async function materialize(key: string, destination: string) {
  if (config.mode === 'local')
    await pipeline(createReadStream(localPath(key)), createWriteStream(destination));
  else {
    const r = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    await pipeline(r.Body as Readable, createWriteStream(destination));
  }
}
export async function deleteObject(key: string) {
  if (config.mode === 'local') await unlink(localPath(key)).catch(() => {});
  else await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
}
// Readable.toWeb() crashes the process ("Controller is already closed") when the browser
// aborts a range request mid-transfer, which <video> does on every seek. This pull-based
// stream reads on demand and tolerates cancellation at any point.
function fileRangeStream(file: string, start: number, end: number): ReadableStream<Uint8Array> {
  let handle: import('node:fs/promises').FileHandle | null = null;
  let pos = start;
  let done = false;
  const close = async () => {
    done = true;
    const h = handle;
    handle = null;
    await h?.close().catch(() => {});
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (done) return;
          handle ??= await open(file, 'r');
          const want = Math.min(256 * 1024, end - pos + 1);
          if (want <= 0) {
            await close();
            controller.close();
            return;
          }
          const buf = new Uint8Array(want);
          const { bytesRead } = await handle.read(buf, 0, want, pos);
          if (done) return;
          if (!bytesRead) {
            await close();
            controller.close();
            return;
          }
          pos += bytesRead;
          controller.enqueue(bytesRead === want ? buf : buf.subarray(0, bytesRead));
        } catch (e) {
          await close();
          if (!done) controller.error(e);
        }
      },
      async cancel() {
        await close();
      },
    },
    { highWaterMark: 2 },
  );
}
export async function streamObject(
  key: string,
  start: number,
  end: number,
): Promise<ReadableStream> {
  if (config.mode === 'local') return fileRangeStream(localPath(key), start, end);
  const r = await s3().send(
    new GetObjectCommand({ Bucket: bucket(), Key: key, Range: `bytes=${start}-${end}` }),
  );
  return r.Body!.transformToWebStream();
}
export async function objectExists(key: string) {
  if (config.mode === 'local')
    return stat(localPath(key))
      .then(() => true)
      .catch(() => false);
  try {
    const r = await s3().send(
      new GetObjectCommand({ Bucket: bucket(), Key: key, Range: 'bytes=0-0' }),
    );
    await r.Body?.transformToByteArray();
    return true;
  } catch {
    return false;
  }
}
