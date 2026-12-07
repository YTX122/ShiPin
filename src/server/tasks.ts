import { db, id, now, type DB } from './db';
import { config, videoKey, withVideoConfigLock } from './config';
import { capabilitiesFor, resolveVideoModel } from './video-service';
import { seedanceProvider, ProviderTerminal, findSubmittedTask, explain } from './seedance';
import { need, HttpError } from './errors';
import { generationBaseSchema, generationSchema, timelineSchema } from '../shared/validation';
import { duration, sourceSpan } from '../shared/timeline';
import { ownedAsset, createAsset, createAssetFromFile, run } from './media';
import { getBuffer, materialize } from './storage';
import { tempDir, removeTemp } from './temp';
import {
  falProvider,
  downloadResult,
  SubmissionUncertain,
  type ProviderRef,
  type VideoProvider,
} from './provider';
import { renderTimelineToFile } from './render';
import { relayReady, relayUpload, relayDelete } from './relay';
import { planClips } from '../shared/clips';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { GenerationInput, TimelineProject, VideoTask, TaskStatus } from '../shared/types';
export interface TaskRow extends VideoTask {
  user_id: string;
  provider_id: string | null;
  quota_reserved: boolean;
  cancel_requested: boolean;
  lease_until: string | null;
  attempts: number;
  updated_at: string;
}
export const terminal = (s: TaskStatus) =>
  ['succeeded', 'failed', 'cancelled', 'uncertain'].includes(s);
// Seedance r2v rejects reference videos under ~409,600 pixels (854×480 passes, 640×360 fails)
// and very large ones. Scale into that window keeping the aspect ratio; 24 fps matches output.
export function referenceVideoFilter(width: number, height: number) {
  const w0 = width || 1280;
  const h0 = height || 720;
  const pixels = w0 * h0;
  let scale = 1;
  if (pixels < 409600) scale = Math.sqrt(409600 / pixels);
  if (Math.max(w0, h0) * scale > 1920) scale = 1920 / Math.max(w0, h0);
  const even = (n: number) => Math.max(2, Math.ceil(n / 2) * 2);
  return `scale=${even(w0 * scale)}:${even(h0 * scale)}:flags=lanczos,fps=24,setsar=1`;
}
// The gateway accepts anything up to ~64 MB and moves several MB/s, so the old "0.25 MB/s,
// reject over 10 MB" rule was wrong in both directions. Normalise instead of refusing: fit the
// long edge to 2048 px, keep the aspect ratio inside Volcengine's 0.4–2.5 window by padding
// onto white, and encode JPEG. The caller never has to think about image rules.
export async function referenceImage(
  objectKey: string,
  mime: string,
  width: number,
  height: number,
) {
  const original = await getBuffer(objectKey);
  const ratio = width && height ? width / height : 1;
  const inWindow = ratio >= 0.4 && ratio <= 2.5 && Math.min(width, height) >= 300;
  if (original.length <= 400 * 1024 && Math.max(width, height) <= 2048 && inWindow)
    return { data: original, mime };
  const scale = Math.min(1, 2048 / Math.max(width, height));
  let w = Math.max(2, Math.round((width * scale) / 2) * 2);
  let h = Math.max(2, Math.round((height * scale) / 2) * 2);
  // Too wide → grow the height; too tall → grow the width. Padding is white, like a photo card.
  if (w / h > 2.5) h = Math.max(2, Math.ceil(w / 2.5 / 2) * 2);
  if (w / h < 0.4) w = Math.max(2, Math.ceil((h * 0.4) / 2) * 2);
  const dir = await tempDir('ref-');
  try {
    const src = path.join(dir, 'in.' + (objectKey.split('.').pop() || 'png'));
    const out = path.join(dir, 'out.jpg');
    await materialize(objectKey, src);
    await run(config.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-protocol_whitelist',
      'file,pipe',
      '-i',
      src,
      '-f',
      'lavfi',
      '-i',
      `color=c=white:s=${w}x${h}`,
      '-filter_complex',
      `[0:v]scale=w=min(${w}\\,iw*${h}/ih):h=min(${h}\\,ih*${w}/iw):force_original_aspect_ratio=decrease,format=rgba[fg];[1:v][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuvj420p`,
      '-frames:v',
      '1',
      '-q:v',
      '3',
      out,
    ]);
    const data = await readFile(out);
    return data.length < original.length ? { data, mime: 'image/jpeg' } : { data: original, mime };
  } catch {
    return { data: original, mime };
  } finally {
    await removeTemp(dir);
  }
}
export async function validateTimelineAssets(userId: string, p: TimelineProject, d?: DB) {
  for (const c of p.clips) {
    const t = p.tracks.find((t) => t.id === c.trackId)!;
    if (t.kind === 'subtitle') continue;
    const a = await ownedAsset(userId, c.assetId!, d);
    need(t.kind === 'audio' ? a.has_audio : a.kind !== 'audio', 400, '素材类型与轨道不匹配');
    need(
      a.kind === 'image' || c.inPoint + sourceSpan(c) <= a.duration + 0.08,
      400,
      `片段「${a.name.slice(0, 40)}」超出素材时长：入点 + 时长 × 速度不能超过 ${a.duration.toFixed(1)} 秒`,
    );
  }
}
export async function newTask(
  userId: string,
  kind: 'generation' | 'export',
  raw: unknown,
  key: string,
) {
  const create = () => createTask(userId, kind, raw, key);
  return kind === 'generation' && config.mode === 'local' ? withVideoConfigLock(create) : create();
}
async function createTask(
  userId: string,
  kind: 'generation' | 'export',
  raw: unknown,
  key: string,
) {
  need(/^[a-zA-Z0-9_-]{8,100}$/.test(key), 400, '缺少有效幂等编号');
  const d = await db();
  const [old] = await d.query<TaskRow>(
    'SELECT * FROM tasks WHERE user_id=$1 AND idempotency_key=$2',
    [userId, key],
  );
  if (old) return old;
  const input =
    kind === 'generation'
      ? (config.videoProvider === 'fal' ? generationSchema : generationBaseSchema).parse(raw)
      : timelineSchema.parse(raw);
  if (kind === 'generation') {
    need(videoKey(), 503, '尚未配置视频服务，无法生成真实视频');
    need(config.paidEnabled, 503, '付费生成已由服务端关闭，未提交任何任务');
    const [paused] = await d.query<{ value: boolean }>(
      "SELECT value FROM settings WHERE key='generation_paused'",
    );
    need(!paused?.value, 503, '管理员已暂停生成');
    const i = input as GenerationInput;
    // The client may pick any model the server knows about; the choice is validated here and
    // snapshotted into the task, so a later config change cannot alter an in-flight request.
    const model = await resolveVideoModel(i.model);
    if (model) i.model = model;
    const cap = capabilitiesFor(model || undefined).find((c) => c.input === i.mode);
    need(
      cap,
      400,
      config.videoProvider === 'seedance' && i.mode === 'video'
        ? '所选火山模型不支持参考视频（需要 Seedance 2.0 或 2.5），请换模型或使用文生/图生视频'
        : '请先配置可用的视频模型',
    );
    need(
      cap.durations.includes(i.duration),
      400,
      `所选模型支持 ${cap.durations[0]}–${cap.durations[cap.durations.length - 1]} 秒，当前为 ${i.duration} 秒`,
    );
    // Normalize reference images: legacy single assetId or the ordered assetIds list.
    if (i.mode === 'video') {
      delete i.assetIds;
      delete i.imageRole;
    } else {
      const ids = i.assetIds?.length ? i.assetIds : i.assetId ? [i.assetId] : [];
      need(new Set(ids).size === ids.length, 400, '同一张参考图不能重复添加');
      const refMax = cap.referenceImages ?? 0;
      if (i.mode === 'text') {
        need(!ids.length || refMax > 0, 400, '所选模型不支持文生视频附带参考图');
        need(ids.length <= refMax, 400, `所选模型最多 ${refMax} 张参考图`);
        i.imageRole = ids.length ? 'reference' : undefined;
      } else {
        i.imageRole ??= ids.length === 1 ? 'first_frame' : 'reference';
        if (i.imageRole === 'first_frame')
          need(ids.length === 1, 400, '首帧模式需要且只能选 1 张图片');
        if (i.imageRole === 'first_last') {
          need(cap.firstLastFrame, 400, '所选模型不支持首尾帧');
          need(ids.length === 2, 400, '首尾帧模式需要 2 张图片：第 1 张为首帧，第 2 张为尾帧');
        }
        if (i.imageRole === 'reference') {
          need(refMax > 0, 400, '所选模型不支持多图参考');
          need(ids.length >= 1 && ids.length <= refMax, 400, `多图参考需要 1–${refMax} 张图片`);
        }
      }
      i.assetIds = ids.length ? ids : undefined;
      i.assetId = ids[0];
    }
    if (i.mode !== 'video') {
      // Multi-image reference has no ratio restriction; frame-based modes follow the model.
      const textCap = capabilitiesFor(model || undefined).find((c) => c.input === 'text');
      const ratios =
        i.mode === 'image' && i.imageRole === 'reference'
          ? ['adaptive', ...(textCap?.aspectRatios || [])]
          : cap.aspectRatios;
      need(ratios.includes(i.aspectRatio), 400, '所选模型不支持该画面比例');
    }
    i.resolution ??= cap.resolutions.includes('720p') ? '720p' : (cap.resolutions[0] as never);
    need(
      config.videoProvider !== 'seedance' || cap.resolutions.includes(i.resolution!),
      400,
      `所选模型支持分辨率：${cap.resolutions.join(' / ')}`,
    );
    i.provider = config.videoProvider;
    if (i.provider === 'seedance') {
      i.modelId = model || config.seedanceModel;
      i.seedanceVersion = cap.version || config.seedanceVersion;
    }
    if (i.mode === 'video') {
      // Legacy rows store one assetId + clipStart; newer ones store the ordered clip list.
      // Default is the whole video; ranges come only from the prompt (「视频1 第3到8秒」).
      const ids = i.videoClips?.length
        ? i.videoClips.map((c) => c.assetId)
        : i.assetId
          ? [i.assetId]
          : [];
      need(ids.length, 400, '请选择参考视频');
      const durations: number[] = [];
      for (const [n, aid] of ids.entries()) {
        const a = await ownedAsset(userId, aid);
        need(a.kind === 'video' && a.duration > 0, 400, `视频${n + 1} 不是有效的视频素材`);
        if (i.provider === 'seedance')
          need(
            a.width / a.height >= 0.4 && a.width / a.height <= 2.5,
            400,
            `视频${n + 1} 的宽高比超出 0.4–2.5，火山不接受这样的参考视频`,
          );
        durations.push(a.duration);
      }
      const legacy = !i.videoClips?.length;
      const limits = cap.referenceVideos ??
        // fal joins the clips into one source video for its single-video model.
        { maxCount: 8, maxTotal: legacy ? Infinity : i.duration, minEach: 0.5 };
      const plan = legacy
        ? {
            clips: [{ start: i.clipStart, end: durations[0], how: 'full' as const }],
            error: i.clipStart < durations[0] - 0.5 ? undefined : '片段起点超出视频时长',
          }
        : planClips(durations, i.prompt, limits);
      need(!plan.error, 400, plan.error!);
      if (i.provider === 'seedance') {
        need(
          relayReady(),
          503,
          '火山参考视频需要公网地址：请管理员先配置参考视频中转存储（RELAY_S3_*）。本次未提交、不扣配额',
        );
        // The gateway rejects fixed ratios for reference-video tasks; output follows the input.
        i.aspectRatio = 'adaptive';
      }
      i.videoClips = ids.map((assetId, n) => ({
        assetId,
        start: plan.clips[n].start,
        end: plan.clips[n].end,
      }));
      i.assetId = ids[0];
      i.clipStart = plan.clips[0].start;
    }
    let totalBytes = 0;
    for (const [n, aid] of (i.assetIds || []).entries()) {
      const a = await ownedAsset(userId, aid);
      need(a.kind === 'image', 400, `第 ${n + 1} 个参考素材不是图片`);
      totalBytes += Number(a.bytes);
      // No size / aspect / pixel-count rules here: referenceImage() normalises every image into
      // what the gateway accepts, so users never have to resize or convert anything.
      if (a.width < 16 || a.height < 16) need(false, 400, `第 ${n + 1} 张参考图无法识别`);
    }
    // Images are sent as Base64 (≈ 4/3 size); the gateway request body limit is 64 MB.
    need(totalBytes <= 200 * 1024 * 1024, 413, '参考图合计请控制在 200 MB 内');
  } else {
    need(duration(input as TimelineProject) > 0, 400, '请先添加片段');
    await validateTimelineAssets(userId, input as TimelineProject);
  }
  return d.transaction(async (tx) => {
    const [u] = await tx.query<{ quota: number; reserved: number; disabled: boolean }>(
      'SELECT quota,reserved,disabled FROM users WHERE id=$1 FOR UPDATE',
      [userId],
    );
    need(u && !u.disabled, 403, '账号已停用');
    if (kind === 'export') await validateTimelineAssets(userId, input as TimelineProject, tx);
    else
      for (const aid of new Set([
        ...((input as GenerationInput).assetId ? [(input as GenerationInput).assetId!] : []),
        ...((input as GenerationInput).assetIds || []),
      ]))
        await ownedAsset(userId, aid, tx);
    const [existing] = await tx.query<TaskRow>(
      'SELECT * FROM tasks WHERE user_id=$1 AND idempotency_key=$2',
      [userId, key],
    );
    if (existing) return existing;
    const [active] = await tx.query<{ n: string }>(
      "SELECT count(*) AS n FROM tasks WHERE user_id=$1 AND status NOT IN ('succeeded','failed','cancelled')",
      [userId],
    );
    need(
      Number(active.n) < 3,
      429,
      '已有 3 个任务在进行或核对中，先等它们结束（「核对中」的任务约 2 分钟内会自动处理），或在任务记录里取消排队中的任务',
    );
    const tid = id();
    if (kind === 'generation') {
      need(u.quota - u.reserved > 0, 403, '生成配额不足，请联系管理员');
      await tx.query('UPDATE users SET reserved=reserved+1 WHERE id=$1', [userId]);
    }
    await tx.query(
      'INSERT INTO tasks(id,user_id,kind,status,input,idempotency_key,quota_reserved,created_at,updated_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$8)',
      [tid, userId, kind, 'queued', JSON.stringify(input), key, kind === 'generation', now()],
    );
    if (kind === 'generation') await ledger(tx, userId, tid, 'reserve', 1);
    const [row] = await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1', [tid]);
    return row;
  });
}
async function ledger(tx: DB, uid: string, tid: string, action: string, amount: number) {
  await tx.query(
    'INSERT INTO quota_ledger(id,user_id,task_id,action,amount,created_at) VALUES($1,$2,$3,$4,$5,$6)',
    [id(), uid, tid, action, amount, now()],
  );
}
export async function settle(
  tid: string,
  status: 'succeeded' | 'failed' | 'cancelled',
  result: string | null = null,
  error: string | null = null,
) {
  await (
    await db()
  ).transaction(async (tx) => {
    const [t] = await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 FOR UPDATE', [tid]);
    if (!t || ['succeeded', 'failed', 'cancelled'].includes(t.status)) return;
    if (t.quota_reserved) {
      await tx.query('UPDATE users SET reserved=reserved-1,quota=quota-$2 WHERE id=$1', [
        t.user_id,
        status === 'succeeded' ? 1 : 0,
      ]);
      await ledger(tx, t.user_id, tid, status === 'succeeded' ? 'consume' : 'release', 1);
    }
    await tx.query(
      'UPDATE tasks SET status=$2,result_asset_id=$3,error=$4,progress=$5,quota_reserved=FALSE,lease_until=NULL,updated_at=$6 WHERE id=$1',
      [tid, status, result, error, status === 'succeeded' ? 100 : 0, now()],
    );
  });
}
export async function cancelTask(uid: string, tid: string) {
  const d = await db();
  await d.transaction(async (tx) => {
    const [t] = await tx.query<TaskRow>(
      'SELECT * FROM tasks WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [tid, uid],
    );
    need(t, 404, '任务不存在');
    need(!terminal(t.status), 409, '任务已结束或需要人工核对');
    await tx.query(
      "UPDATE tasks SET cancel_requested=TRUE,status=CASE WHEN status='running' THEN 'cancelling' ELSE status END,updated_at=$2 WHERE id=$1",
      [tid, now()],
    );
  });
}
// Re-poll an accepted provider task (e.g. result download failed). Only query/download,
// never resubmits, so it cannot create another paid generation.
export async function resumeTask(uid: string, tid: string) {
  const d = await db();
  const rows = await d.query<TaskRow>(
    "UPDATE tasks SET status='running',error=NULL,lease_until=NULL,updated_at=$3 WHERE id=$1 AND user_id=$2 AND kind='generation' AND status='uncertain' AND provider_id IS NOT NULL RETURNING id",
    [tid, uid, now()],
  );
  need(rows.length, 409, '只有已被供应商接收、结果待获取的任务可以重新获取');
}
// Uncertain = we sent a request but never saw the answer. Ask the gateway's own task list:
// adopt the task if it exists, otherwise fail it and release quota. Never resubmits.
const g = globalThis as unknown as { zomioReconciling?: boolean };
export async function reconcileUncertain() {
  if (g.zomioReconciling || config.videoProvider !== 'seedance' || !config.seedanceKey) return;
  g.zomioReconciling = true;
  try {
    const d = await db();
    const rows = await d.query<TaskRow>(
      "SELECT * FROM tasks WHERE kind='generation' AND status='uncertain' AND provider_id IS NULL AND input->>'provider'='seedance' AND updated_at<$1 ORDER BY created_at LIMIT 10",
      [new Date(Date.now() - 120000).toISOString()],
    );
    if (!rows.length) return;
    const known = await d.query<{ provider_id: string }>(
      "SELECT provider_id FROM tasks WHERE provider_id IS NOT NULL AND input->>'provider'='seedance'",
    );
    const used = new Set(known.map((k) => JSON.parse(k.provider_id).requestId as string));
    for (const t of rows) {
      const since = new Date(t.updated_at).getTime();
      let found: string | null;
      try {
        found = await findSubmittedTask(t.input as GenerationInput, since, used);
      } catch {
        return; // gateway unreachable: try again next round
      }
      if (found) {
        used.add(found);
        const url = 'https://zhili.zomio.cn/api/v3/contents/generations/tasks/' + found;
        await d.query(
          "UPDATE tasks SET status='running',error=NULL,lease_until=NULL,provider_id=$2,updated_at=$3 WHERE id=$1 AND status='uncertain'",
          [
            t.id,
            JSON.stringify({
              provider: 'seedance',
              requestId: found,
              statusUrl: url,
              resultUrl: url,
              cancelUrl: url,
            }),
            now(),
          ],
        );
      } else
        await settle(
          t.id,
          'failed',
          null,
          explain(
            '网关没有收到这次提交（已向网关核对），本次不扣配额',
            '直接重新生成即可。如果用了很多张或很大的参考图，本站已自动压缩，重新提交会快很多。',
          ),
        );
    }
  } finally {
    g.zomioReconciling = false;
  }
}
export async function recoverStale() {
  const d = await db();
  await d.query(
    "UPDATE tasks SET status='uncertain',error='提交期间进程中断，需人工核对供应商，禁止自动重提',lease_until=NULL WHERE kind='generation' AND status='submitting' AND provider_id IS NULL AND lease_until<$1",
    [now()],
  );
  await d.query(
    "UPDATE tasks SET status='queued',lease_until=NULL WHERE kind='export' AND status IN ('running','cancelling') AND lease_until<$1",
    [now()],
  );
}
export async function processTask(tid: string, injectedProvider?: VideoProvider) {
  const d = await db();
  const [t] = await d.query<TaskRow>(
    "UPDATE tasks SET lease_until=$2,attempts=attempts+1 WHERE id=$1 AND status IN ('queued','running','cancelling') AND (lease_until IS NULL OR lease_until<$3) RETURNING *",
    [tid, new Date(Date.now() + 60000).toISOString(), now()],
  );
  if (!t) return;
  const service = (t.input as GenerationInput).provider || 'fal';
  const provider = injectedProvider || (service === 'seedance' ? seedanceProvider : falProvider);
  const controller = new AbortController();
  let paidAccepted = !!t.provider_id;
  let submittedAt = 0;
  let busy = false;
  // Reference videos put in the relay bucket by this run; deleted once the task is over.
  const relayKeys: string[] = [];
  const beat = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const [r] = await d.query<TaskRow>(
        'UPDATE tasks SET lease_until=$2 WHERE id=$1 RETURNING *',
        [tid, new Date(Date.now() + 60000).toISOString()],
      );
      if (r?.cancel_requested && t.kind === 'export') controller.abort();
    } catch {
    } finally {
      busy = false;
    }
  }, 3000);
  beat.unref();
  try {
    if (t.cancel_requested && !t.provider_id) {
      await settle(tid, 'cancelled');
      return;
    }
    if (t.kind === 'export') {
      await d.query("UPDATE tasks SET status='running' WHERE id=$1", [tid]);
      const rendered = await renderTimelineToFile(
        t.user_id,
        t.input as TimelineProject,
        (p) => {
          void d.query('UPDATE tasks SET progress=$2 WHERE id=$1', [tid, p]);
        },
        controller.signal,
      );
      try {
        const [latest] = await d.query<TaskRow>('SELECT * FROM tasks WHERE id=$1', [tid]);
        if (latest.cancel_requested) {
          await settle(tid, 'cancelled');
          return;
        }
        // Long exports can be several GB: move the file into storage instead of buffering it.
        const a = await createAssetFromFile(
          t.user_id,
          (t.input as TimelineProject).name + '.mp4',
          rendered.file,
          'export',
        );
        await settle(tid, 'succeeded', a.id);
      } finally {
        await removeTemp(rendered.dir);
      }
      return;
    }
    let ref: ProviderRef | undefined = t.provider_id ? JSON.parse(t.provider_id) : undefined;
    if (!ref) {
      const [account] = await d.query<{ disabled: boolean }>(
        'SELECT disabled FROM users WHERE id=$1',
        [t.user_id],
      );
      const [pause] = await d.query<{ value: boolean }>(
        "SELECT value FROM settings WHERE key='generation_paused'",
      );
      need(
        account && !account.disabled && !pause.value && config.paidEnabled && videoKey(service),
        503,
        '生成暂不可用，未向供应商提交任务',
      );
      const i = t.input as GenerationInput;
      let url: string | undefined;
      const images: string[] = [];
      if (i.mode === 'video') {
        // Ranges were fixed when the task was created (whole video unless the prompt narrows it).
        const clips = i.videoClips?.length
          ? i.videoClips
          : [{ assetId: i.assetId!, start: i.clipStart, end: undefined }];
        const dir = await tempDir('source-');
        try {
          const parts: string[] = [];
          for (const [n, c] of clips.entries()) {
            const a = await ownedAsset(t.user_id, c.assetId);
            need(a.kind === 'video', 400, `视频${n + 1} 不是有效的视频素材`);
            const src = path.join(dir, `source-${n}.` + a.object_key.split('.').pop());
            await materialize(a.object_key, src);
            const start = c.start ?? 0;
            const end = Math.min(c.end ?? a.duration, a.duration);
            const part = path.join(dir, `part-${n}.mp4`);
            await run(config.ffmpeg, [
              '-hide_banner',
              '-loglevel',
              'error',
              '-y',
              '-ss',
              String(start),
              '-protocol_whitelist',
              'file,pipe',
              '-i',
              src,
              '-t',
              String(Math.max(0.1, end - start)),
              '-vf',
              service === 'seedance'
                ? referenceVideoFilter(a.width, a.height)
                : "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=25,setsar=1",
              ...(service === 'seedance' ? ['-c:a', 'aac', '-b:a', '128k'] : ['-an']),
              '-c:v',
              'libx264',
              '-preset',
              'fast',
              '-crf',
              '20',
              '-pix_fmt',
              'yuv420p',
              '-movflags',
              '+faststart',
              part,
            ]);
            parts.push(part);
          }
          need(parts.length, 400, '参考视频没有可用片段');
          if (service === 'seedance') {
            // Each clip is its own reference video (视频1、视频2…), fetched by Volcengine.
            for (const part of parts) {
              const r = await relayUpload(part);
              relayKeys.push(r.key);
              images.push(r.url);
            }
            url = images[0];
          } else {
            // fal's model takes one source video: join the clips in order.
            let out = parts[0];
            if (parts.length > 1) {
              const list = path.join(dir, 'parts.txt');
              await writeFile(list, parts.map((p) => `file '${p.replace(/\\/g, '/')}'`).join('\n'));
              out = path.join(dir, 'reference.mp4');
              await run(config.ffmpeg, [
                '-hide_banner',
                '-loglevel',
                'error',
                '-y',
                '-f',
                'concat',
                '-safe',
                '0',
                '-i',
                list,
                '-an',
                '-c:v',
                'libx264',
                '-preset',
                'fast',
                '-movflags',
                '+faststart',
                out,
              ]);
            }
            url = await provider.upload(await readFile(out), 'reference.mp4', 'video/mp4');
          }
        } finally {
          await removeTemp(dir);
        }
      } else {
        // Older tasks only stored assetId; newer ones store the ordered list.
        const ids = i.assetIds?.length ? i.assetIds : i.assetId ? [i.assetId] : [];
        for (const aid of ids) {
          const a = await ownedAsset(t.user_id, aid);
          const img =
            service === 'seedance'
              ? await referenceImage(a.object_key, a.mime, a.width, a.height)
              : { data: await getBuffer(a.object_key), mime: a.mime };
          images.push(
            await provider.upload(
              img.data,
              'reference.' + (img.mime === 'image/jpeg' ? 'jpg' : a.object_key.split('.').pop()),
              img.mime,
            ),
          );
        }
        url = images[0];
      }
      const [check] = await d.query<TaskRow>('SELECT * FROM tasks WHERE id=$1', [tid]);
      if (check.cancel_requested) {
        await settle(tid, 'cancelled');
        return;
      }
      await d.query("UPDATE tasks SET status='submitting',updated_at=$2 WHERE id=$1", [tid, now()]);
      submittedAt = Date.now();
      const [permission] = await d.query<{ disabled: boolean }>(
        "SELECT u.disabled OR (s.value::text='true') AS disabled FROM users u CROSS JOIN settings s WHERE u.id=$1 AND s.key='generation_paused'",
        [t.user_id],
      );
      need(permission && !permission.disabled, 503, '账号已停用或生成已暂停');
      ref = await provider.submit(i, url, images);
      paidAccepted = true;
      await d.query("UPDATE tasks SET provider_id=$2,status='running',updated_at=$3 WHERE id=$1", [
        tid,
        JSON.stringify(ref),
        now(),
      ]);
    }
    let failures = 0;
    for (;;) {
      const [latest] = await d.query<TaskRow>('SELECT * FROM tasks WHERE id=$1', [tid]);
      if (latest.cancel_requested) {
        try {
          if (await provider.cancel(ref)) {
            await settle(tid, 'cancelled');
            return;
          }
        } catch {}
        await d.query("UPDATE tasks SET status='cancelling' WHERE id=$1", [tid]);
      }
      let status: 'queued' | 'running' | 'complete';
      try {
        status = await provider.status(ref);
        failures = 0;
      } catch (e) {
        if (e instanceof ProviderTerminal) throw e;
        if (++failures >= 10) {
          await d.query(
            "UPDATE tasks SET lease_until=NULL,error='供应商暂不可查询，将继续查询已有任务，不重新提交' WHERE id=$1",
            [tid],
          );
          return;
        }
        await new Promise((r) => setTimeout(r, Math.min(30000, 3000 * failures)));
        continue;
      }
      if (status === 'complete') {
        await d.query('UPDATE tasks SET progress=90 WHERE id=$1', [tid]);
        // Result links are valid for 24 h; retry transient download errors instead of
        // leaving a paid, finished video stranded as "uncertain".
        let data: Buffer | undefined;
        for (let attempt = 1; ; attempt++) {
          try {
            data = await downloadResult(await provider.result(ref), service);
            break;
          } catch (e) {
            if (attempt >= 4) throw e;
            await new Promise((r) =>
              setTimeout(r, process.env.NODE_ENV === 'test' ? 5 : 3000 * attempt),
            );
          }
        }
        const gi = t.input as GenerationInput;
        const stamp = new Date().toISOString().slice(5, 16).replace('T', ' ').replace(':', '');
        const a = await createAsset(
          t.user_id,
          `AI ${gi.mode === 'image' ? '图生' : gi.mode === 'video' ? '视频生' : '文生'} ${gi.resolution || ''} ${gi.duration}s ${stamp}.mp4`.replace(
            /\s+/g,
            ' ',
          ),
          data!,
          'ai',
        );
        need(a.kind === 'video' && a.duration > 0, 502, '供应商返回的内容不是有效视频');
        await settle(tid, 'succeeded', a.id);
        return;
      }
      // Seedance does not report percentage; estimate from elapsed time (~150 s per 5 s clip)
      // so the bar moves, capped below 90 until the result is actually downloaded.
      const elapsed = (Date.now() - new Date(t.created_at).getTime()) / 1000;
      const expected = 60 + 25 * ((t.input as GenerationInput).duration || 5);
      await d.query('UPDATE tasks SET progress=GREATEST(progress,$2) WHERE id=$1', [
        tid,
        status === 'queued' ? 5 : Math.min(88, Math.round(10 + (78 * elapsed) / expected)),
      ]);
      await new Promise((r) => setTimeout(r, 4000));
    }
  } catch (e) {
    if (e instanceof ProviderTerminal) await settle(tid, e.status, null, e.message);
    else if (e instanceof SubmissionUncertain) {
      await d.query(
        "UPDATE tasks SET status='uncertain',error=$2,lease_until=NULL,updated_at=$3 WHERE id=$1",
        [tid, e.message, submittedAt ? new Date(submittedAt).toISOString() : now()],
      );
    } else if (controller.signal.aborted) await settle(tid, 'cancelled');
    else {
      const [latest] = await d.query<TaskRow>('SELECT * FROM tasks WHERE id=$1', [tid]);
      if (t.kind === 'generation' && (paidAccepted || latest.provider_id)) {
        await d.query("UPDATE tasks SET status='uncertain',error=$2,lease_until=NULL WHERE id=$1", [
          tid,
          '供应商已接收任务，但结果处理失败：' +
            (e instanceof HttpError ? e.message : '下载或解码异常') +
            '。可在任务卡片点「重新获取结果」，不会重新计费提交',
        ]);
      } else
        await settle(
          tid,
          'failed',
          null,
          e instanceof HttpError
            ? e.message
            : t.kind === 'export'
              ? '导出失败，请检查媒体、字体、FFmpeg 和可用空间'
              : '生成失败，请检查服务配置与参考素材',
        );
    }
  } finally {
    clearInterval(beat);
    if (relayKeys.length) {
      // Keep links alive while the provider may still fetch them (queued/running/uncertain);
      // the presigned URL expires on its own and a bucket lifecycle rule removes leftovers.
      const [row] = await d
        .query<{ status: TaskStatus }>('SELECT status FROM tasks WHERE id=$1', [tid])
        .catch(() => [] as { status: TaskStatus }[]);
      if (row && ['succeeded', 'failed', 'cancelled'].includes(row.status))
        await relayDelete(relayKeys);
    }
  }
}
