// Short-lived public links for Seedance reference videos.
// Volcengine only fetches reference videos from a web URL (Base64 is refused and the
// Zomio gateway has no upload endpoint), so each trimmed clip is put in a separate
// S3-compatible bucket (Volcengine TOS, Aliyun OSS, Cloudflare R2, MinIO …), shared as a
// presigned GET link that expires, and deleted when the task ends.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { readFile } from 'node:fs/promises';
import { need } from './errors';

export interface RelayConfig {
  endpoint: string; // https://tos-s3-cn-beijing.volces.com
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  pathStyle: boolean;
}
export function relayConfig(
  env: Record<string, string | undefined> = process.env,
): RelayConfig | null {
  const endpoint = (env.RELAY_S3_ENDPOINT || '').trim().replace(/\/+$/, '');
  const bucket = (env.RELAY_S3_BUCKET || '').trim();
  const accessKey = (env.RELAY_S3_ACCESS_KEY || '').trim();
  const secretKey = (env.RELAY_S3_SECRET_KEY || '').trim();
  if (!endpoint || !bucket || !accessKey || !secretKey) return null;
  // The model provider fetches the link from the internet: plain http or private hosts fail.
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(endpoint)) return null;
  return {
    endpoint,
    region: (env.RELAY_S3_REGION || 'us-east-1').trim(),
    bucket,
    accessKey,
    secretKey,
    pathStyle: env.RELAY_S3_PATH_STYLE === 'true',
  };
}
export const relayReady = () => !!relayConfig();

const hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();
const encode = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
// AWS Signature V4 query-string presign for GET (the scheme every S3-compatible store accepts).
export function presignGet(c: RelayConfig, key: string, expires: number, now = new Date()) {
  const u = new URL(c.endpoint);
  const host = c.pathStyle ? u.host : `${c.bucket}.${u.host}`;
  const path =
    (c.pathStyle ? `/${encode(c.bucket)}` : '') + '/' + key.split('/').map(encode).join('/');
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${c.region}/s3/aws4_request`;
  const query: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${c.accessKey}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expires)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  const qs = query
    .map(([k, v]) => [encode(k), encode(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonical = ['GET', path, qs, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, hex(canonical)].join('\n');
  let k = hmac('AWS4' + c.secretKey, day);
  for (const part of [c.region, 's3', 'aws4_request']) k = hmac(k, part);
  const signature = createHmac('sha256', k).update(toSign).digest('hex');
  return `${u.protocol}//${host}${path}?${qs}&X-Amz-Signature=${signature}`;
}
function client(c: RelayConfig) {
  return new S3Client({
    endpoint: c.endpoint,
    region: c.region,
    forcePathStyle: c.pathStyle,
    credentials: { accessKeyId: c.accessKey, secretAccessKey: c.secretKey },
  });
}
// Upload one clip and return a link that stays valid long enough for the provider to fetch it.
export async function relayUpload(file: string): Promise<{ key: string; url: string }> {
  const c = relayConfig();
  need(
    c,
    503,
    '火山参考视频需要公网地址：请先配置参考视频中转存储（RELAY_S3_*），本次未提交、不扣配额',
  );
  const key = `zomio-reference/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.mp4`;
  await client(c).send(
    new PutObjectCommand({
      Bucket: c.bucket,
      Key: key,
      Body: await readFile(file),
      ContentType: 'video/mp4',
    }),
  );
  return { key, url: presignGet(c, key, 6 * 3600) };
}
// Best effort: a lifecycle rule on the bucket should also expire leftovers after 1 day.
export async function relayDelete(keys: string[]) {
  const c = relayConfig();
  if (!c) return;
  for (const Key of keys)
    await client(c)
      .send(new DeleteObjectCommand({ Bucket: c.bucket, Key }))
      .catch(() => {});
}
