import { config } from './config';
import { HttpError, need } from './errors';
import { SubmissionUncertain, type VideoProvider, type ProviderRef } from './provider';
import type { GenerationInput, SeedanceVersion } from '../shared/types';
import { promptWithoutRanges } from '../shared/clips';

// Fixed, independently observed gateway video route. Credentials never go to fal.
const tasksUrl = 'https://zhili.zomio.cn/api/v3/contents/generations/tasks';
const modelsUrl = 'https://zhili.zomio.cn/v1/models';
export class ProviderTerminal extends Error {
  constructor(
    public status: 'failed' | 'cancelled',
    message: string,
  ) {
    super(message);
  }
}
// Gateway error text helps users fix prompts/parameters. Strip anything token-like and bound it.
export function gatewayReason(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const e = (data as { error?: unknown }).error;
  const pick = (v: unknown) => (typeof v === 'string' ? v : '');
  const code = e && typeof e === 'object' ? pick((e as { code?: unknown }).code) : '';
  const msg =
    e && typeof e === 'object'
      ? pick((e as { message?: unknown }).message)
      : pick(e) || pick((data as { message?: unknown }).message);
  const text = [code, msg]
    .filter(Boolean)
    .join('：')
    .replace(/(sk|ak|key|Bearer)[-_ ]?[A-Za-z0-9._-]{12,}/gi, '***')
    .replace(/[A-Za-z0-9_-]{24,}/g, (w) => (/\d/.test(w) && /[A-Za-z]/.test(w) ? '***' : w))
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .trim();
  const key = config.seedanceKey;
  return (key && key.length >= 8 ? text.split(key).join('***') : text).slice(0, 240);
}
async function readReason(r: Response, allowPlain = false) {
  try {
    const text = await r.text();
    if (!text.trim()) return '';
    try {
      const reason = gatewayReason(JSON.parse(text));
      if (reason) return reason;
    } catch {}
    // Proxy 502s come back as HTML. Only 5xx bodies are summarised; a 4xx plain body could be
    // an upstream page carrying customer data, so it is dropped rather than echoed.
    if (!allowPlain) return '';
    const plain = text
      .replace(/<[^>]{0,200}>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    return gatewayReason({ error: { message: plain } });
  } catch {
    return '';
  }
}
export function seedanceHttpMessage(status: number) {
  if (status === 401)
    return 'Zomio 网关密钥认证失败（HTTP 401）。请在配置视频服务中更换有效的网关密钥。';
  if (status === 403) return 'Zomio 网关拒绝访问（HTTP 403）。请检查该密钥的视频模型权限。';
  if (status === 402) return 'Zomio 网关余额或授信不足（HTTP 402），请到网关后台核对。';
  if (status === 429) return 'Zomio 网关请求受限（HTTP 429），请稍后核对任务记录。';
  return `Zomio 网关拒绝请求（HTTP ${status}），请核对视频模型及参数。`;
}
function taskUrl(ref: ProviderRef) {
  need(
    ref.provider === 'seedance' && /^[a-zA-Z0-9_-]{1,160}$/.test(ref.requestId),
    502,
    '火山任务编号无效',
  );
  // Never trust provider-supplied URLs or forward the secret to another host.
  return tasksUrl + '/' + encodeURIComponent(ref.requestId);
}
async function request(url: string, key: string, method = 'GET', body?: unknown) {
  need(key, 503, '尚未配置 Zomio 网关视频密钥');
  const text = body ? JSON.stringify(body) : undefined;
  // The gateway receives uploads at roughly 0.25 MB/s, so allow ~8 s per MB of body.
  const mb = (text?.length || 0) / 1048576;
  return fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: text,
    redirect: 'error',
    signal: AbortSignal.timeout(Math.round(Math.min(300000, 45000 + mb * 8000))),
  });
}
async function boundedJson(r: Response): Promise<Record<string, unknown>> {
  need(r.body, 502, '网关响应为空');
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      need(total <= 1024 * 1024, 502, '网关响应过大');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(502, '网关响应格式不正确');
  }
}
export async function readSeedanceModels(key: string) {
  let r: Response;
  try {
    r = await request(modelsUrl, key);
  } catch {
    throw new HttpError(502, '无法连接 Zomio 网关，未提交生成，请稍后重试');
  }
  need(r.ok, 502, seedanceHttpMessage(r.status));
  const data = await boundedJson(r);
  need(Array.isArray(data.data), 502, '网关未返回可识别的模型列表');
  const models = data.data.slice(0, 3000).flatMap((v: unknown) => {
    if (!v || typeof v !== 'object') return [];
    const item = v as Record<string, unknown>;
    if (
      typeof item.id !== 'string' ||
      item.id.length < 1 ||
      item.id.length > 160 ||
      /[\u0000-\u001F\u007F]/.test(item.id) ||
      !/^[\p{L}\p{N}._:/ -]+$/u.test(item.id)
    )
      return [];
    return /seedance/i.test(item.id) || item.kind === 'video' || item.type === 'video'
      ? [item.id]
      : [];
  });
  return {
    authenticated: true,
    models: [...new Set(models)].sort(),
    verified: false,
    message: models.length
      ? '密钥已通过模型列表认证。未生成视频，尚不能证明模型有生成权限。'
      : '密钥已通过模型列表认证，但未发现可识别的视频模型。可填写网关后台给出的准确模型 ID；不要填写聊天模型。',
  };
}
// Every user-facing failure is "what happened" + "how to fix it" (+ the gateway's own words),
// one per line, so the task card can show the fix at a glance.
export function explain(title: string, fix: string, raw = '') {
  return title + '\n怎么改：' + fix + (raw ? '\n网关原文：' + raw : '');
}
// content[0] is the prompt, content[n] is the n-th reference image.
const imageNo = (raw: string) => Number(raw.match(/content\[(\d+)\]/)?.[1] || 0);
export function explainGateway(status: number, raw: string, model = '') {
  const http = status ? `（HTTP ${status}）` : '';
  const n = imageNo(raw);
  const img = n ? `第 ${n} 张参考图` : '参考图';
  if (/PrivacyInformation|real person/i.test(raw))
    return explain(
      `${img}被火山判定含真人人脸，已拒绝生成${http}`,
      `${n ? `删掉或换掉第 ${n} 张图` : '换掉含人脸的图'}（插画、3D、动漫风格或不露正脸的图可以通过），其余图片保留即可。本次不扣配额。`,
      raw,
    );
  if (/InputImageSensitiveContentDetected/i.test(raw))
    return explain(`${img}没有通过火山内容安全审核${http}`, `换掉${n ? `第 ${n} 张` : '这张'}图后重试。本次不扣配额。`, raw);
  if (/InputTextSensitiveContentDetected/i.test(raw))
    return explain(
      `提示词没有通过火山内容安全审核${http}`,
      '改写提示词：去掉真人姓名、品牌商标、暴力或色情相关的描述后重试。本次不扣配额。',
      raw,
    );
  if (/Output\w*SensitiveContentDetected/i.test(raw))
    return explain(
      '生成出的视频没有通过火山内容安全审核，已被拦截',
      '换一种描述方式，或换掉参考图后再试。本次不扣配额。',
      raw,
    );
  if (/model_disabled|model not enabled|model_not_found|does not exist|InvalidEndpointOrModel/i.test(raw))
    return explain(
      `网关没有为这个密钥开通模型「${model.slice(0, 80)}」${http}`,
      '打开「配置视频服务」，点「验证密钥并读取模型」，从列表里选一个模型并保存。',
      raw,
    );
  // The gateway answers "this video model is served at /kling" when the model belongs to another
  // vendor entry. That entry may not be deployed on this host at all, so name the real cause.
  const servedAt = raw.match(/served at (\/[a-z0-9_-]+)/i);
  if (servedAt)
    return explain(
      `这个模型不属于火山方舟通道，网关要求改走 ${servedAt[1]} 入口${http}`,
      `当前部署的聚合入口 /api/v3/contents/generations/tasks 不代理 ${servedAt[1]} 的模型。要么在配置里换回 doubao-seedance 系列，要么请网关方在后台把这个模型的上游路由指到聚合入口（vendor 字段）。`,
      raw,
    );
  if (status === 401 || /AuthenticationError|invalid api key|unauthorized/i.test(raw))
    return explain(`网关密钥无效或已过期${http}`, '在「配置视频服务」里填入新的网关密钥并保存。', raw);
  if (status === 402 || /insufficient|balance|quota_exceeded|AccountOverdue/i.test(raw))
    return explain(`网关账户余额不足${http}`, '到执理网关后台充值后重试。', raw);
  if (status === 429 || /RateLimit|too many/i.test(raw))
    return explain(`网关请求太频繁或并发已满${http}`, '等 1 分钟再试，别同时开太多生成任务。', raw);
  if (status === 403)
    return explain(`网关拒绝访问${http}`, '确认这个密钥开通了视频模型，必要时到执理网关后台检查权限。', raw);
  if (/InvalidParameter|invalid/i.test(raw)) {
    const fix = /duration/i.test(raw)
      ? '把时长改到模型支持的范围内（界面滑块的两端就是上下限）。'
      : /ratio/i.test(raw)
        ? '换一个画面比例；首帧图生视频请选「跟随参考图」。'
        : /resolution/i.test(raw)
          ? '换一个分辨率（Fast / Mini 模型只支持 480P、720P）。'
          : /image|content\[/i.test(raw)
            ? `检查${img}：短边至少 300 像素，宽高比在 0.4–2.5 之间。`
            : '调整时长、分辨率、比例或参考图张数后重试。';
    return explain(`网关认为参数不合法${http}`, fix, raw);
  }
  return explain(
    status ? `网关拒绝了这次请求${http}` : '火山视频生成失败',
    '根据下面的网关原文调整后重试；看不懂就把这段原文发给管理员。本次不扣配额。',
    raw,
  );
}
// Back-compat for callers/tests that only need the human part of a refusal.
export function friendlyReason(reason: string) {
  return /PrivacyInformation|real person|SensitiveContentDetected/i.test(reason)
    ? explainGateway(0, reason)
    : '';
}
export function seedancePayload(i: GenerationInput, images?: string | string[]) {
  need(i.modelId, 400, '请先配置火山视频模型 ID');
  const version: SeedanceVersion = i.seedanceVersion || '2.0';
  if (i.mode === 'video') {
    // Reference videos (r2v): presigned https links from the relay bucket, in clip order.
    const videos = Array.isArray(images) ? images : images ? [images] : [];
    need(version !== '1.0', 400, 'Seedance 1.0 不支持参考视频');
    need(videos.length >= 1 && videos.length <= 3, 400, '参考视频需要 1–3 段');
    need(
      videos.every((u) => /^https:\/\//.test(u)),
      400,
      '火山参考视频必须是公网 https 地址',
    );
    const content: Record<string, unknown>[] = [
      { type: 'text', text: promptWithoutRanges(i.prompt) },
      ...videos.map((url) => ({ type: 'video_url', video_url: { url }, role: 'reference_video' })),
    ];
    return {
      model: i.modelId,
      content,
      duration: i.duration,
      // Fixed ratios fail when the model treats the task as video extension.
      ratio: 'adaptive',
      resolution: i.resolution || '720p',
      generate_audio: true,
      watermark: false,
    };
  }
  const imgs = Array.isArray(images) ? images : images ? [images] : [];
  need(
    imgs.every((u) => u.startsWith('data:image/')),
    400,
    '火山参考图格式无效',
  );
  const content: Record<string, unknown>[] = [{ type: 'text', text: i.prompt }];
  const image = (url: string, role: string) => ({ type: 'image_url', image_url: { url }, role });
  // First frame, first + last frame and multi-image reference are mutually exclusive.
  const role = i.mode === 'text' ? (imgs.length ? 'reference' : null) : i.imageRole || 'first_frame';
  if (i.mode === 'image') need(imgs.length, 400, '火山图生视频需要有效的参考图');
  if (role === 'first_frame') {
    need(imgs.length === 1, 400, '首帧模式需要 1 张图片');
    content.push(image(imgs[0], 'first_frame'));
  } else if (role === 'first_last') {
    need(imgs.length === 2, 400, '首尾帧模式需要 2 张图片');
    content.push(image(imgs[0], 'first_frame'), image(imgs[1], 'last_frame'));
  } else if (role === 'reference') {
    const max = version === '2.5' ? 30 : version === '2.0' ? 9 : 0;
    need(max, 400, 'Seedance 1.0 不支持多图参考');
    need(imgs.length <= max, 400, `Seedance ${version} 多图参考最多 ${max} 张`);
    for (const url of imgs) content.push(image(url, 'reference_image'));
  }
  // 2.5 frame-based image-to-video only accepts ratio=adaptive; reference mode has no limit.
  const frames = role === 'first_frame' || role === 'first_last';
  const ratio = frames && version === '2.5' ? 'adaptive' : i.aspectRatio;
  return {
    model: i.modelId,
    content,
    duration: i.duration,
    ratio,
    resolution: i.resolution || '720p',
    ...(version === '1.0' ? {} : { generate_audio: true }),
    watermark: false,
  };
}
async function getTask(ref: ProviderRef) {
  const r = await request(taskUrl(ref), config.seedanceKey);
  need(r.ok, 502, seedanceHttpMessage(r.status));
  const data = await boundedJson(r);
  need(data.id === ref.requestId && typeof data.status === 'string', 502, '火山任务响应不匹配');
  return data;
}
// After an uncertain submission, look at the gateway's own task list. Returns the matching
// task ID, or null when the gateway provably has no such task in the window.
export async function findSubmittedTask(
  i: GenerationInput,
  submittedAt: number,
  exclude: Set<string>,
): Promise<string | null> {
  const r = await request(tasksUrl + '?page_num=1&page_size=50', config.seedanceKey);
  need(r.ok, 502, seedanceHttpMessage(r.status));
  const data = await boundedJson(r);
  need(Array.isArray(data.items), 502, '网关任务列表格式不正确');
  const match = (data.items as Record<string, unknown>[])
    .filter((t) => {
      const at = Number(t.created_at) * 1000;
      return (
        typeof t.id === 'string' &&
        !exclude.has(t.id) &&
        at >= submittedAt - 15000 &&
        at <= submittedAt + 10 * 60000 &&
        t.model === i.modelId &&
        Number(t.duration) === i.duration &&
        (!t.resolution || t.resolution === (i.resolution || '720p'))
      );
    })
    .sort((a, b) => Number(a.created_at) - Number(b.created_at))[0];
  return match ? String(match.id) : null;
}
export const seedanceProvider: VideoProvider = {
  async upload(data, _name, mime) {
    need(
      ['image/jpeg', 'image/png', 'image/webp', 'image/bmp', 'image/tiff', 'image/gif'].includes(
        mime,
      ),
      400,
      '火山本机通道仅支持参考图片，不支持上传参考视频',
    );
    need(data.length <= 40 * 1024 * 1024, 413, '火山参考图请控制在 40 MB 内');
    // Official image Base64 input avoids publishing any private localhost media URL.
    return `data:${mime};base64,${data.toString('base64')}`;
  },
  async submit(input, imageUrl, images) {
    need(config.seedanceKey && config.paidEnabled, 503, '火山付费生成尚未启用');
    const payload = seedancePayload(input, images?.length ? images : imageUrl);
    // A 5xx means the gateway itself failed before accepting anything, so one bounded retry is
    // safe and recovers most of the transient 502s. Timeouts are NOT retried: the task may exist.
    for (let attempt = 0; ; attempt++) {
      let r: Response;
      try {
        r = await request(tasksUrl, config.seedanceKey, 'POST', payload);
      } catch (e) {
        const timeout = (e as Error)?.name === 'TimeoutError';
        throw new SubmissionUncertain(
          explain(
            timeout ? '上传到网关超时，网关一直没有回应' : '连不上网关，不确定这次提交是否送达',
            '不用重复提交：本站会在 2 分钟后自动向网关核对，网关没收到就自动退回配额并标记失败，收到了就继续生成。',
          ),
        );
      }
      if (r.ok) return await accept(r);
      // A 4xx is a definitive rejection: nothing was created, and the reason is actionable.
      if (r.status < 500 && r.status !== 408)
        throw new HttpError(502, explainGateway(r.status, await readReason(r), String(payload.model)));
      const reason = await readReason(r, true);
      // The gateway's own credentials to Volcengine can break; retrying then never helps.
      if (/upstream_unauthor|upstream creden/i.test(reason))
        throw new HttpError(
          502,
          explain(
            '网关到火山的授权失效（网关上游返回 401）',
            '这次不是你的提示词或素材的问题，重试也不会成功。需要到 Zomio 网关后台重新绑定/续期火山上游密钥；修好后直接重新生成，本次不扣配额。',
            reason,
          ),
        );
      // 408 and 5xx other than 502/503 are not retried: the gateway may have accepted the task.
      if ((r.status === 502 || r.status === 503) && attempt < 2) {
        await new Promise((ok) =>
          setTimeout(ok, process.env.NODE_ENV === 'test' ? 1 : 2000 * (attempt + 1)),
        );
        continue;
      }
      throw new SubmissionUncertain(
        explain(
          `网关暂时出错（HTTP ${r.status}），不确定这次提交是否送达`,
          '不用重复提交：本站会在 2 分钟后自动向网关核对，没收到就自动退回配额。',
          reason,
        ),
      );
    }

    // 2xx: the gateway handed us a task id. Anything unreadable here means a paid task may exist.
    async function accept(r: Response): Promise<ProviderRef> {
      const data = await boundedJson(r).catch(() => {
        throw new SubmissionUncertain('火山可能已接收任务，但任务编号无法确认，请人工核对');
      });
      if (typeof data.id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(data.id))
        throw new SubmissionUncertain('火山可能已接收任务，但任务编号无法确认，请人工核对');
      const url = tasksUrl + '/' + encodeURIComponent(data.id);
      return {
        provider: 'seedance',
        requestId: data.id,
        statusUrl: url,
        resultUrl: url,
        cancelUrl: url,
      };
    }
  },
  async status(ref) {
    const data = await getTask(ref);
    const s = String(data.status).toLowerCase();
    if (s === 'succeeded' || s === 'success' || s === 'completed') return 'complete';
    if (s === 'queued' || s === 'pending' || s === 'submitted') return 'queued';
    if (s === 'running' || s === 'processing' || s === 'in_progress') return 'running';
    if (data.status === 'cancelled') throw new ProviderTerminal('cancelled', '供应商已确认取消');
    if (data.status === 'failed' || data.status === 'expired') {
      throw new ProviderTerminal(
        'failed',
        data.status === 'expired'
          ? explain('火山视频任务排队太久已过期', '直接重新生成即可。本次不扣配额。')
          : explainGateway(0, gatewayReason(data), String(data.model || '')),
      );
    }
    throw new HttpError(502, '火山任务状态暂不可识别');
  },
  async result(ref) {
    const data = await getTask(ref);
    const content = (data.content || {}) as { video_url?: unknown; file_url?: unknown };
    const url = [content.video_url, content.file_url, data.video_url].find(
      (v): v is string => typeof v === 'string' && v.startsWith('https://'),
    );
    need(url, 502, '火山尚未返回可下载的视频');
    return url;
  },
  async cancel(ref) {
    // Running tasks cannot be cancelled. Never DELETE a completed task: it deletes its record.
    const before = await getTask(ref);
    if (before.status === 'cancelled') return true;
    if (before.status !== 'queued') return false;
    const r = await request(taskUrl(ref), config.seedanceKey, 'DELETE');
    if (!r.ok) return false;
    // A 2xx alone is not cancellation proof; a race can delete a finished record.
    return (await getTask(ref)).status === 'cancelled';
  },
};
