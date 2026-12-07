import { z, ZodError } from 'zod';
import { randomBytes } from 'node:crypto';
import { db, id, now, audit } from './db';
import { config, videoKey } from './config';
import { relayReady } from './relay';
import {
  currentCapabilities,
  providerLabel,
  videoServiceState,
  configureVideoService,
  probeVideoModels,
  selectableVideoModels,
  refreshVideoModels,
  autoFillVideoModels,
} from './video-service';
import {
  user,
  session,
  logout,
  checkOrigin,
  passwordHash,
  passwordMatches,
  hash,
  rateLimit,
  safeUser,
} from './auth';
import { need, HttpError } from './errors';
import { ensureLocalWorkers, wakeWorkers } from './queue';
import {
  newTask,
  cancelTask,
  resumeTask,
  validateTimelineAssets,
  settle,
  type TaskRow,
} from './tasks';
import { timelineSchema } from '../shared/validation';
import {
  createAsset,
  createAssetFromFile,
  ownedAsset,
  publicAsset,
  MAX_UPLOAD_BYTES,
  type AssetRow,
} from './media';
import { tempDir, removeTemp } from './temp';
import { thumbnailStrip, waveform, STRIP_FRAMES } from './previews';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { deleteObject, streamObject, initStorage, diskSpace } from './storage';
import type { User, ProjectRecord } from '../shared/types';
import { handleDirector } from './director';
const email = z
  .string()
  .email()
  .max(180)
  .transform((v) => v.toLowerCase());
const credentials = z.object({
  email,
  password: z.string().min(12, '密码至少 12 位').max(128),
  name: z.string().trim().min(1).max(40).optional(),
});
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
async function limitedBody(req: Request, max: number) {
  need(Number(req.headers.get('content-length') || 0) <= max, 413, '请求内容过大');
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const x = await reader.read();
      if (x.done) break;
      n += x.value.length;
      need(n <= max, 413, '请求内容过大');
      parts.push(x.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const result = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    result.set(p, at);
    at += p.length;
  }
  return result;
}
async function body(req: Request) {
  const data = await limitedBody(req, 2_000_000);
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    throw new HttpError(400, '请求格式不正确');
  }
}
function publicTask(t: TaskRow) {
  return {
    id: t.id,
    kind: t.kind,
    status: t.status,
    input: t.input,
    progress: t.progress,
    error: t.error,
    result_asset_id: t.result_asset_id,
    created_at: t.created_at,
    resumable: t.kind === 'generation' && t.status === 'uncertain' && !!t.provider_id,
  };
}
async function projects(uid: string, pid?: string) {
  return (await db()).query<ProjectRecord>(
    'SELECT id,name,timeline,revision,updated_at FROM projects WHERE user_id=$1' +
      (pid ? ' AND id=$2' : '') +
      ' ORDER BY updated_at DESC',
    pid ? [uid, pid] : [uid],
  );
}
export async function handle(req: Request): Promise<Response> {
  try {
    checkOrigin(req);
    const url = new URL(req.url);
    const parts = url.pathname
      .replace(/^\/api\/?/, '')
      .split('/')
      .filter(Boolean);
    const route = parts.join('/');
    const method = req.method;
    const d = await db();
    ensureLocalWorkers();
    if (route === 'health') {
      await d.query('SELECT 1');
      return json({ ok: true, runtime: config.mode, paidGenerationEnabled: config.paidEnabled });
    }
    if (route === 'auth/status' && method === 'GET') {
      const [n] = await d.query<{ n: string }>('SELECT count(*) AS n FROM users');
      return json({ needsSetup: Number(n.n) === 0, local: config.mode === 'local' });
    }
    if (route === 'auth/setup' && method === 'POST') {
      need(config.mode === 'local', 403, '正式环境请使用管理员初始化命令');
      const p = credentials.parse(await body(req));
      const password = await passwordHash(p.password);
      const uid = id();
      await d.transaction(async (tx) => {
        await tx.query("SELECT key FROM settings WHERE key='generation_paused' FOR UPDATE");
        const [n] = await tx.query<{ n: string }>('SELECT count(*) AS n FROM users');
        need(Number(n.n) === 0, 409, '管理员已初始化');
        await tx.query(
          'INSERT INTO users(id,email,name,password_hash,role,created_at) VALUES($1,$2,$3,$4,$5,$6)',
          [uid, p.email, p.name || '管理员', password, 'admin', now()],
        );
      });
      await initStorage();
      await audit(uid, 'admin.bootstrap');
      return json({ ok: true }, 201, { 'Set-Cookie': await session(uid) });
    }
    if (route === 'auth/login' && method === 'POST') {
      const p = z.object({ email, password: z.string().max(128) }).parse(await body(req));
      await rateLimit(p.email);
      const [u] = await d.query<User & { password_hash: string }>(
        'SELECT * FROM users WHERE email=$1',
        [p.email],
      );
      const valid = await passwordMatches(
        p.password,
        u?.password_hash || '00000000000000000000000000000000:' + ''.padEnd(128, '0'),
      );
      need(u && !u.disabled && valid, 401, '邮箱或密码错误，或账号已停用');
      await audit(u.id, 'auth.login');
      return json({ user: safeUser(u) }, 200, { 'Set-Cookie': await session(u.id) });
    }
    if (route === 'auth/register' && method === 'POST') {
      const p = credentials.extend({ invite: z.string().min(20).max(200) }).parse(await body(req));
      await rateLimit(p.email);
      const password = await passwordHash(p.password);
      const uid = id();
      await d.transaction(async (tx) => {
        const [invite] = await tx.query<{ id: string; email: string | null }>(
          'SELECT * FROM invitations WHERE token_hash=$1 AND used_by IS NULL AND expires_at>$2 FOR UPDATE',
          [hash(p.invite), now()],
        );
        need(invite, 400, '邀请码无效、已使用或已过期');
        need(!invite.email || invite.email === p.email, 400, '该邀请仅限指定邮箱');
        const [exists] = await tx.query('SELECT id FROM users WHERE email=$1', [p.email]);
        need(!exists, 409, '邮箱已注册');
        await tx.query(
          'INSERT INTO users(id,email,name,password_hash,role,created_at) VALUES($1,$2,$3,$4,$5,$6)',
          [uid, p.email, p.name || p.email.split('@')[0], password, 'user', now()],
        );
        await tx.query('UPDATE invitations SET used_by=$2 WHERE id=$1', [invite.id, uid]);
      });
      await audit(uid, 'auth.register');
      return json({ ok: true }, 201, { 'Set-Cookie': await session(uid) });
    }
    if (route === 'auth/logout' && method === 'POST')
      return json({ ok: true }, 200, { 'Set-Cookie': await logout(req) });
    const u = await user(req, parts[0] === 'admin');
    const director = await handleDirector(req, u, parts);
    if (director) return director;
    if (route === 'auth/me' && method === 'GET') {
      const [size] = await d.query<{ bytes: string }>(
        'SELECT COALESCE(SUM(bytes),0) AS bytes FROM assets WHERE user_id=$1',
        [u.id],
      );
      return json({ user: u, storageUsed: Number(size.bytes) });
    }
    if (route === 'providers' && method === 'GET') {
      const [s] = await d.query<{ value: boolean }>(
        "SELECT value FROM settings WHERE key='generation_paused'",
      );
      autoFillVideoModels();
      const videoModels = await selectableVideoModels();
      return json({
        provider: config.videoProvider,
        providerLabel: providerLabel(),
        videoInputNotice:
          config.videoProvider === 'seedance' && !relayReady()
            ? '火山只从公网地址读取参考视频（不收 Base64）。请管理员在 .env.local 配置参考视频中转存储 RELAY_S3_*（火山 TOS / 阿里云 OSS / R2 等），配好后即可生成。'
            : undefined,
        videoRelayReady: config.videoProvider !== 'seedance' || relayReady(),
        configured: !!videoKey(),
        enabled: config.paidEnabled && !s.value,
        verified: false,
        gatewayConfigured: !!config.seedanceKey,
        gatewayVideoVerified: false,
        modelId: config.seedanceModel,
        videoModels,
        capabilities: currentCapabilities(),
        runtime: config.mode,
      });
    }
    if (route === 'admin/video-service' && method === 'GET') return json(await videoServiceState());
    if (route === 'admin/video-service' && method === 'PATCH')
      return json(await configureVideoService(req, u, await body(req)));
    if (route === 'admin/video-service/models' && method === 'POST')
      return json(await probeVideoModels(req, u, await body(req)));
    if (route === 'admin/video-service/models/refresh' && method === 'POST')
      return json(await refreshVideoModels(u));
    if (route === 'assets' && method === 'GET')
      return json({
        assets: (
          await d.query<AssetRow>(
            'SELECT * FROM assets WHERE user_id=$1 ORDER BY created_at DESC',
            [u.id],
          )
        ).map(publicAsset),
      });
    // Raw streaming upload: body is the file itself, written to disk chunk by chunk, so
    // multi-GB videos never sit in memory. The browser uses this for every upload.
    if (route === 'assets/raw' && method === 'POST') {
      const declared = Number(req.headers.get('content-length') || 0);
      need(declared <= MAX_UPLOAD_BYTES, 413, '单个文件不能超过 4 GB');
      await rateLimit('upload:' + u.id, 60);
      const name = decodeURIComponent(req.headers.get('x-file-name') || 'upload').slice(0, 180);
      need(req.body, 400, '请选择文件');
      const dir = await tempDir('upload-');
      try {
        const file = path.join(dir, 'upload.bin');
        const out = createWriteStream(file, { mode: 0o600 });
        const reader = req.body.getReader();
        let n = 0;
        try {
          for (;;) {
            const x = await reader.read();
            if (x.done) break;
            n += x.value.length;
            need(n <= MAX_UPLOAD_BYTES, 413, '单个文件不能超过 4 GB');
            if (!out.write(x.value)) await once(out, 'drain');
          }
        } finally {
          await reader.cancel().catch(() => {});
          out.end();
          await once(out, 'close');
        }
        need(n > 0, 400, '文件为空');
        const a = await createAssetFromFile(u.id, name, file, 'upload');
        await audit(u.id, 'asset.upload', { assetId: a.id, bytes: a.bytes });
        return json({ asset: publicAsset(a) }, 201);
      } finally {
        await removeTemp(dir);
      }
    }
    if (route === 'assets' && method === 'POST') {
      need(
        Number(req.headers.get('content-length') || 0) <= 201 * 1024 * 1024,
        413,
        '单文件最大 200 MB',
      );
      await rateLimit('upload:' + u.id, 40);
      const form = await new Response(await limitedBody(req, 201 * 1024 * 1024), {
        headers: { 'content-type': req.headers.get('content-type') || '' },
      }).formData();
      const file = form.get('file');
      need(file instanceof File, 400, '请选择文件');
      need(file.size <= 200 * 1024 * 1024, 413, '单文件最大 200 MB');
      const a = await createAsset(u.id, file.name, Buffer.from(await file.arrayBuffer()), 'upload');
      await audit(u.id, 'asset.upload', { assetId: a.id, bytes: a.bytes });
      return json({ asset: publicAsset(a) }, 201);
    }
    if (parts[0] === 'assets' && parts[1]) {
      const aid = z.string().uuid().parse(parts[1]);
      const a = await ownedAsset(u.id, aid);
      if (parts[2] === 'strip' && method === 'GET') {
        need(a.kind !== 'audio', 400, '音频素材没有画面缩略图');
        const data = await thumbnailStrip(a);
        return new Response(new Uint8Array(data), {
          headers: {
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'private, max-age=86400',
            'X-Strip-Frames': String(a.kind === 'image' ? 1 : STRIP_FRAMES),
          },
        });
      }
      if (parts[2] === 'waveform' && method === 'GET') {
        need(a.has_audio, 400, '这个素材没有声音');
        return json({ peaks: Array.from(await waveform(a)) }, 200, {
          'Cache-Control': 'private, max-age=86400',
        });
      }
      if (parts[2] === 'content' && (method === 'GET' || method === 'HEAD')) {
        const bytes = Number(a.bytes);
        const range = req.headers.get('range');
        let start = 0,
          end = bytes - 1;
        if (range) {
          const m = range.match(/^bytes=(\d*)-(\d*)$/);
          if (!m || (!m[1] && !m[2]))
            return new Response(null, {
              status: 416,
              headers: { 'Content-Range': `bytes */${bytes}` },
            });
          if (!m[1]) start = Math.max(0, bytes - Number(m[2]));
          else {
            start = Number(m[1]);
            if (m[2]) end = Math.min(end, Number(m[2]));
          }
          if (start > end || start >= bytes)
            return new Response(null, {
              status: 416,
              headers: { 'Content-Range': `bytes */${bytes}` },
            });
        }
        const headers: Record<string, string> = {
          'Content-Type': a.mime,
          'Content-Length': String(end - start + 1),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, no-store',
          'Content-Disposition': `${url.searchParams.has('download') ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(a.name)}`,
        };
        if (range) headers['Content-Range'] = `bytes ${start}-${end}/${bytes}`;
        return new Response(
          method === 'HEAD' ? null : await streamObject(a.object_key, start, end),
          { status: range ? 206 : 200, headers },
        );
      }
      if (method === 'DELETE' && parts.length === 2) {
        await d.transaction(async (tx) => {
          await tx.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [u.id]);
          const [project] = await tx.query(
            'SELECT id FROM projects WHERE user_id=$1 AND timeline::text LIKE $2 LIMIT 1',
            [u.id, '%' + aid + '%'],
          );
          const [version] = await tx.query(
            'SELECT v.id FROM project_versions v JOIN projects p ON p.id=v.project_id WHERE p.user_id=$1 AND v.timeline::text LIKE $2 LIMIT 1',
            [u.id, '%' + aid + '%'],
          );
          const [task] = await tx.query(
            "SELECT id FROM tasks WHERE user_id=$1 AND status NOT IN ('succeeded','failed','cancelled') AND input::text LIKE $2 LIMIT 1",
            [u.id, '%' + aid + '%'],
          );
          need(
            !project && !version && !task,
            409,
            '素材正被项目、版本或未完成任务引用，请先移除引用',
          );
          await tx.query('UPDATE tasks SET result_asset_id=NULL WHERE result_asset_id=$1', [aid]);
          await tx.query('UPDATE skills SET cover_asset_id=NULL WHERE cover_asset_id=$1', [aid]);
          await tx.query('DELETE FROM assets WHERE id=$1 AND user_id=$2', [aid, u.id]);
        });
        await deleteObject(a.object_key);
        const { rm } = await import('node:fs/promises');
        for (const suffix of ['-strip.jpg', '-wave.bin'])
          await rm(path.join(config.dataDir, 'previews', aid + suffix), { force: true });
        await audit(u.id, 'asset.delete', { assetId: aid });
        return json({ ok: true });
      }
    }
    if (route === 'projects' && method === 'GET') return json({ projects: await projects(u.id) });
    if (route === 'projects' && method === 'POST') {
      const raw = await body(req);
      const p = timelineSchema.parse(raw.timeline);
      const pid = id();
      await d.transaction(async (tx) => {
        await tx.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [u.id]);
        await validateTimelineAssets(u.id, p, tx);
        await tx.query(
          'INSERT INTO projects(id,user_id,name,timeline,updated_at) VALUES($1,$2,$3,$4::jsonb,$5)',
          [pid, u.id, p.name, JSON.stringify(p), now()],
        );
      });
      return json({ project: (await projects(u.id, pid))[0] }, 201);
    }
    if (parts[0] === 'projects' && parts[1]) {
      const pid = z.string().uuid().parse(parts[1]);
      const [existing] = await projects(u.id, pid);
      need(existing, 404, '项目不存在');
      if (parts.length === 2 && method === 'GET') return json({ project: existing });
      if (parts[2] === 'versions' && method === 'GET')
        return json({
          versions: await d.query(
            'SELECT id,timeline,created_at FROM project_versions WHERE project_id=$1 ORDER BY created_at DESC LIMIT 30',
            [pid],
          ),
        });
      if (parts[2] === 'versions' && method === 'POST') {
        await d.query(
          'INSERT INTO project_versions(id,project_id,timeline,created_at) VALUES($1,$2,$3::jsonb,$4)',
          [id(), pid, JSON.stringify(existing.timeline), now()],
        );
        await d.query(
          'DELETE FROM project_versions WHERE project_id=$1 AND id NOT IN (SELECT id FROM project_versions WHERE project_id=$1 ORDER BY created_at DESC LIMIT 30)',
          [pid],
        );
        return json({ ok: true });
      }
      if (parts.length === 2 && method === 'PUT') {
        const raw = await body(req);
        const p = timelineSchema.parse(raw.timeline);
        const rev = z.number().int().min(1).parse(raw.revision);
        await d.transaction(async (tx) => {
          await tx.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [u.id]);
          await validateTimelineAssets(u.id, p, tx);
          const rows = await tx.query(
            'UPDATE projects SET name=$3,timeline=$4::jsonb,revision=revision+1,updated_at=$5 WHERE id=$1 AND user_id=$2 AND revision=$6 RETURNING id',
            [pid, u.id, p.name, JSON.stringify(p), now(), rev],
          );
          need(rows.length, 409, '项目已在其他页面更新，请先刷新再编辑，未覆盖服务器版本');
        });
        return json({ project: (await projects(u.id, pid))[0] });
      }
      if (parts.length === 2 && method === 'DELETE') {
        await d.query('DELETE FROM projects WHERE id=$1 AND user_id=$2', [pid, u.id]);
        return json({ ok: true });
      }
    }
    if (route === 'tasks' && method === 'GET')
      return json({
        tasks: (
          await d.query<TaskRow>(
            'SELECT * FROM tasks WHERE user_id=$1 ORDER BY created_at DESC LIMIT 60',
            [u.id],
          )
        ).map(publicTask),
      });
    if (route === 'tasks' && method === 'POST') {
      const p = z
        .object({ kind: z.enum(['generation', 'export']), input: z.unknown() })
        .parse(await body(req));
      const task = await newTask(u.id, p.kind, p.input, req.headers.get('idempotency-key') || '');
      void wakeWorkers().catch(() => {});
      return json({ task: publicTask(task) }, 202);
    }
    if (parts[0] === 'tasks' && parts[1] && parts[2] === 'resume' && method === 'POST') {
      await resumeTask(u.id, z.string().uuid().parse(parts[1]));
      void wakeWorkers().catch(() => {});
      return json({ ok: true, message: '正在重新查询供应商任务并下载结果，不会重复计费' });
    }
    if (parts[0] === 'tasks' && parts[1] && parts[2] === 'cancel' && method === 'POST') {
      await cancelTask(u.id, z.string().uuid().parse(parts[1]));
      void wakeWorkers().catch(() => {});
      return json({ ok: true, message: '已请求取消；运行中的供应商任务可能继续执行并计费' });
    }
    if (route === 'admin/overview' && method === 'GET') {
      const users = (
        await d.query<User>(
          'SELECT id,email,name,role,disabled,quota,reserved,storage_limit FROM users ORDER BY created_at',
        )
      ).map(safeUser);
      const tasks = (
        await d.query<TaskRow & { email: string }>(
          'SELECT t.*,u.email FROM tasks t JOIN users u ON u.id=t.user_id ORDER BY t.created_at DESC LIMIT 100',
        )
      ).map((t) => ({ ...publicTask(t), email: t.email }));
      const usage = await d.query(
        'SELECT user_id,COALESCE(SUM(bytes),0) AS bytes FROM assets GROUP BY user_id',
      );
      return json({
        users,
        tasks,
        usage,
        audit: await d.query(
          'SELECT id,user_id,action,detail,created_at FROM audit ORDER BY created_at DESC LIMIT 100',
        ),
        freeBytes: await diskSpace(),
        generationPaused: (
          await d.query<{ value: boolean }>(
            "SELECT value FROM settings WHERE key='generation_paused'",
          )
        )[0].value,
      });
    }
    if (route === 'admin/invitations' && method === 'POST') {
      const p = z
        .object({ email: email.optional(), days: z.number().int().min(1).max(30).default(7) })
        .parse(await body(req));
      const token = randomBytes(24).toString('hex');
      await d.query(
        'INSERT INTO invitations(id,token_hash,email,expires_at,created_by) VALUES($1,$2,$3,$4,$5)',
        [
          id(),
          hash(token),
          p.email || null,
          new Date(Date.now() + p.days * 86400000).toISOString(),
          u.id,
        ],
      );
      await audit(u.id, 'invite.create', { email: p.email || null });
      return json({ invite: token });
    }
    if (parts[0] === 'admin' && parts[1] === 'users' && parts[2] && method === 'PATCH') {
      const uid = z.string().uuid().parse(parts[2]);
      const p = z
        .object({
          quotaDelta: z.number().int().min(-100000).max(100000).optional(),
          disabled: z.boolean().optional(),
          storageLimitGB: z.number().min(1).max(1000).optional(),
        })
        .parse(await body(req));
      need(!(uid === u.id && p.disabled), 400, '不能停用当前管理员');
      await d.transaction(async (tx) => {
        const [target] = await tx.query<User>('SELECT * FROM users WHERE id=$1 FOR UPDATE', [uid]);
        need(target, 404, '账号不存在');
        const quota = target.quota + (p.quotaDelta || 0);
        need(quota >= target.reserved, 400, '剩余配额不能低于已预占数量');
        await tx.query('UPDATE users SET quota=$2,disabled=$3,storage_limit=$4 WHERE id=$1', [
          uid,
          quota,
          p.disabled ?? target.disabled,
          p.storageLimitGB ? Math.floor(p.storageLimitGB * 1024 ** 3) : target.storage_limit,
        ]);
        if (p.disabled) await tx.query('DELETE FROM sessions WHERE user_id=$1', [uid]);
        if (p.quotaDelta)
          await tx.query(
            'INSERT INTO quota_ledger(id,user_id,action,amount,created_at) VALUES($1,$2,$3,$4,$5)',
            [id(), uid, 'admin_adjust', p.quotaDelta, now()],
          );
      });
      await audit(u.id, 'user.update', { userId: uid, ...p });
      return json({ ok: true });
    }
    if (route === 'admin/generation' && method === 'PATCH') {
      const p = z.object({ paused: z.boolean() }).parse(await body(req));
      await d.query("UPDATE settings SET value=$1::jsonb WHERE key='generation_paused'", [
        JSON.stringify(p.paused),
      ]);
      await audit(u.id, 'generation.pause', { paused: p.paused });
      return json({ ok: true });
    }
    if (
      parts[0] === 'admin' &&
      parts[1] === 'tasks' &&
      parts[2] &&
      parts[3] === 'resolve' &&
      method === 'POST'
    ) {
      const p = z
        .object({
          outcome: z.enum(['failed', 'cancelled']),
          note: z.string().trim().min(10).max(500),
        })
        .parse(await body(req));
      const [t] = await d.query<TaskRow>("SELECT * FROM tasks WHERE id=$1 AND status='uncertain'", [
        parts[2],
      ]);
      need(t, 409, '只有待核实任务可人工处理');
      await settle(t.id, p.outcome, null, '管理员已核对供应商后处理');
      await audit(u.id, 'task.manual_resolve', { taskId: t.id, note: p.note, outcome: p.outcome });
      return json({ ok: true });
    }
    if (route === 'admin/maintenance' && method === 'POST') {
      await d.query('DELETE FROM sessions WHERE expires_at<$1', [now()]);
      await d.query('DELETE FROM login_attempts WHERE created_at<$1', [
        new Date(Date.now() - 86400000).toISOString(),
      ]);
      await d.query('DELETE FROM audit WHERE created_at<$1', [
        new Date(Date.now() - 90 * 86400000).toISOString(),
      ]);
      await audit(u.id, 'maintenance.run');
      return json({ ok: true });
    }
    throw new HttpError(404, '接口不存在');
  } catch (e) {
    if (e instanceof ZodError) return json({ error: e.issues[0]?.message || '输入不正确' }, 400);
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error('API request failed', { code: (e as { code?: string }).code || 'INTERNAL' });
    return json({ error: '服务暂不可用，请稍后重试；管理员可检查数据库、存储与运行环境' }, 500);
  }
}
