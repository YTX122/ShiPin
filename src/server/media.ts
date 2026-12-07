import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config';
import { removeTemp } from './temp';
import { fileTypeFromBuffer, fileTypeFromFile } from 'file-type';
import { HttpError, need } from './errors';
import { db, id, now, type DB } from './db';
import { putFile, deleteObject } from './storage';
import type { Asset } from '../shared/types';
export interface AssetRow extends Asset {
  user_id: string;
  object_key: string;
}
export async function run(binary: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(binary, args, {
      windowsHide: true,
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(600000)])
        : AbortSignal.timeout(600000),
    });
    let output = '',
      error = '';
    p.stdout.on('data', (d) => {
      output += String(d);
      if (output.length > 8_000_000) p.kill();
    });
    p.stderr.on('data', (d) => {
      error = (error + String(d)).slice(-16000);
    });
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0
        ? resolve(output)
        : reject(new Error(`Media process exited (${code}): ${error.slice(-300)}`)),
    );
  });
}
export async function probe(filename: string) {
  const raw = JSON.parse(
    await run(config.ffprobe, [
      '-v',
      'error',
      '-protocol_whitelist',
      'file,pipe',
      '-show_format',
      '-show_streams',
      '-of',
      'json',
      filename,
    ]),
  );
  const video = raw.streams?.find((s: { codec_type: string }) => s.codec_type === 'video');
  const audio = raw.streams?.some((s: { codec_type: string }) => s.codec_type === 'audio');
  const dur = Number(raw.format?.duration || video?.duration || 0);
  need(video || audio, 415, '文件不能解码');
  return {
    duration: Number.isFinite(dur) ? dur : 0,
    width: Number(video?.width || 0),
    height: Number(video?.height || 0),
    has_audio: !!audio,
  };
}
export const MAX_SOURCE_SECONDS = 1800;
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024;
const ALLOWED = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/ogg',
  'audio/mp4',
  'audio/flac',
  'audio/webm',
  'video/quicktime',
];
/** Probe + sanity-decode a media file on disk. Long files: only short samples are decoded. */
export async function inspectFile(file: string) {
  const size = (await stat(file)).size;
  need(size > 0, 413, '文件为空');
  need(size <= MAX_UPLOAD_BYTES, 413, '单个文件不能超过 4 GB');
  const type = await fileTypeFromFile(file);
  need(type && ALLOWED.includes(type.mime), 415, '文件格式不支持或内容与扩展名不符');
  const metadata = await probe(file);
  const kind = type.mime.startsWith('image/') ? 'image' : metadata.width ? 'video' : 'audio';
  need(kind === 'image' || metadata.duration > 0, 415, '媒体时长无效');
  need(kind === 'image' || metadata.duration <= MAX_SOURCE_SECONDS + 1, 400, '素材最长 30 分钟');
  need(metadata.width <= 8192 && metadata.height <= 8192, 400, '素材尺寸过大');
  // Full decode costs ~real-time on long media; decode the head, middle and tail instead.
  const samples =
    kind === 'image' || metadata.duration <= 20
      ? [null]
      : [0, metadata.duration / 2, Math.max(0, metadata.duration - 3)];
  for (const at of samples)
    await run(config.ffmpeg, [
      '-v',
      'error',
      '-xerror',
      ...(at === null ? [] : ['-ss', String(Math.round(at * 100) / 100)]),
      '-protocol_whitelist',
      'file,pipe',
      '-i',
      file,
      ...(at === null ? [] : ['-t', '2']),
      '-f',
      'null',
      '-',
    ]);
  return { ...metadata, mime: type.mime, ext: type.ext, kind: kind as Asset['kind'], bytes: size };
}
export async function inspect(data: Buffer) {
  need(data.length > 0, 413, '文件为空');
  const type = await fileTypeFromBuffer(data);
  need(type && ALLOWED.includes(type.mime), 415, '文件格式不支持或内容与扩展名不符');
  await mkdir(path.join(config.dataDir, 'tmp'), { recursive: true });
  const dir = await mkdtemp(path.join(config.dataDir, 'tmp', 'inspect-'));
  try {
    const file = path.join(dir, 'input.' + type.ext);
    await writeFile(file, data);
    const { bytes: _, ...m } = await inspectFile(file);
    return m;
  } finally {
    await removeTemp(dir);
  }
}
/** Register a media file already on disk (moved into storage, never loaded into memory). */
export async function createAssetFromFile(
  userId: string,
  name: string,
  file: string,
  source: Asset['source'],
): Promise<AssetRow> {
  const m = await inspectFile(file);
  const aid = id();
  const key = `${userId}/${aid}.${m.ext}`;
  // Check quota before moving the file so a refusal leaves nothing behind.
  await (await db()).transaction(async (tx) => {
    const [u] = await tx.query<{ storage_limit: string }>(
      'SELECT storage_limit FROM users WHERE id=$1 FOR UPDATE',
      [userId],
    );
    const [sum] = await tx.query<{ used: string }>(
      'SELECT COALESCE(SUM(bytes),0) AS used FROM assets WHERE user_id=$1',
      [userId],
    );
    need(u && Number(sum.used) + m.bytes <= Number(u.storage_limit), 413, '素材存储配额不足');
  });
  await putFile(key, file, m.mime);
  try {
    await (await db()).transaction(async (tx) => {
      const [u] = await tx.query<{ storage_limit: string }>(
        'SELECT storage_limit FROM users WHERE id=$1 FOR UPDATE',
        [userId],
      );
      const [sum] = await tx.query<{ used: string }>(
        'SELECT COALESCE(SUM(bytes),0) AS used FROM assets WHERE user_id=$1',
        [userId],
      );
      need(u && Number(sum.used) + m.bytes <= Number(u.storage_limit), 413, '素材存储配额不足');
      await tx.query(
        'INSERT INTO assets(id,user_id,name,kind,mime,bytes,duration,width,height,has_audio,object_key,source,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
        [
          aid,
          userId,
          name.slice(0, 180),
          m.kind,
          m.mime,
          m.bytes,
          m.duration,
          m.width,
          m.height,
          m.has_audio,
          key,
          source,
          now(),
        ],
      );
    });
  } catch (e) {
    await deleteObject(key);
    throw e;
  }
  return {
    duration: m.duration,
    width: m.width,
    height: m.height,
    has_audio: m.has_audio,
    mime: m.mime,
    kind: m.kind,
    id: aid,
    user_id: userId,
    name,
    bytes: m.bytes,
    object_key: key,
    source,
    created_at: now(),
  };
}
export async function createAsset(
  userId: string,
  name: string,
  data: Buffer,
  source: Asset['source'],
): Promise<AssetRow> {
  const type = await fileTypeFromBuffer(data);
  need(data.length > 0 && type && ALLOWED.includes(type.mime), 415, '文件格式不支持或内容与扩展名不符');
  await mkdir(path.join(config.dataDir, 'tmp'), { recursive: true });
  const dir = await mkdtemp(path.join(config.dataDir, 'tmp', 'asset-'));
  try {
    const file = path.join(dir, 'input.' + type.ext);
    await writeFile(file, data);
    return await createAssetFromFile(userId, name, file, source);
  } finally {
    await removeTemp(dir);
  }
}
export async function ownedAsset(userId: string, assetId: string, d?: DB) {
  const [a] = await (d || (await db())).query<AssetRow>(
    'SELECT * FROM assets WHERE id=$1 AND user_id=$2',
    [assetId, userId],
  );
  need(a, 404, '素材不存在或无权限');
  return { ...a, bytes: Number(a.bytes) };
}
export function publicAsset(a: AssetRow): Asset {
  const { user_id: _, object_key: __, ...safe } = a;
  return { ...safe, bytes: Number(safe.bytes) };
}
