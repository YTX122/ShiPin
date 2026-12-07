import { createFalClient } from '@fal-ai/client';
import { config } from './config';
import { HttpError, need } from './errors';
import type { GenerationInput } from '../shared/types';
import { capabilities } from '../shared/capabilities';
export { capabilities } from '../shared/capabilities';
export interface ProviderRef {
  provider?: 'fal' | 'seedance';
  requestId: string;
  statusUrl: string;
  resultUrl: string;
  cancelUrl: string;
}
export interface VideoProvider {
  // url: first uploaded reference; images: every uploaded reference image, in order.
  submit(input: GenerationInput, url?: string, images?: string[]): Promise<ProviderRef>;
  status(ref: ProviderRef): Promise<'queued' | 'running' | 'complete'>;
  result(ref: ProviderRef): Promise<string>;
  cancel(ref: ProviderRef): Promise<boolean>;
  upload(data: Buffer, name: string, mime: string): Promise<string>;
}
export class SubmissionUncertain extends Error {}
function queueUrl(url: string) {
  const u = new URL(url);
  need(
    u.protocol === 'https:' &&
      u.hostname === 'queue.fal.run' &&
      (!u.port || u.port === '443') &&
      !u.username &&
      !u.password,
    502,
    '供应商返回了不受信任的任务地址',
  );
  return url;
}
async function request(url: string, method = 'GET', body?: unknown) {
  return fetch(queueUrl(url), {
    method,
    headers: {
      Authorization: `Key ${config.falKey}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(45000),
    redirect: 'error',
  });
}
export function providerPayload(i: GenerationInput, url?: string) {
  if (i.mode === 'video')
    return {
      prompt: i.prompt,
      video_url: url,
      match_video_length: true,
      match_input_fps: false,
      fps: 25,
      video_size: 'auto',
      preprocessor: i.preprocessor,
      ic_lora: 'match_preprocessor',
      video_strength: i.strength,
      enable_prompt_expansion: false,
      enable_safety_checker: true,
      generate_audio: false,
      video_output_type: 'X264 (.mp4)',
    };
  return {
    prompt: i.prompt,
    ...(i.mode === 'image' ? { image_url: url } : {}),
    duration: i.duration,
    resolution: '1080p',
    aspect_ratio: i.aspectRatio,
    fps: 25,
    generate_audio: true,
    enable_safety_checker: true,
  };
}
export const falProvider: VideoProvider = {
  async upload(data, name, mime) {
    need(config.falKey, 503, '尚未配置视频服务凭据');
    const client = createFalClient({ credentials: config.falKey });
    return client.storage.upload(new File([new Uint8Array(data)], name, { type: mime }));
  },
  async submit(input, url) {
    need(config.falKey && config.paidEnabled, 503, '真实付费生成尚未启用');
    const model = capabilities.find((c) => c.input === input.mode)!.modelId;
    let response: Response;
    try {
      response = await request(
        'https://queue.fal.run/' + model,
        'POST',
        providerPayload(input, url),
      );
    } catch {
      throw new SubmissionUncertain('提交结果未知，请管理员核对供应商任务，不能自动重提');
    }
    if (!response.ok) {
      if (response.status < 500 && response.status !== 408)
        throw new HttpError(
          502,
          `供应商拒绝任务（HTTP ${response.status}），请检查权限、余额与参数`,
        );
      throw new SubmissionUncertain('供应商提交响应不确定，请核对任务');
    }
    try {
      const data = await response.json();
      need(typeof data.request_id === 'string', 502, '缺少任务编号');
      return {
        requestId: data.request_id,
        statusUrl: queueUrl(data.status_url),
        resultUrl: queueUrl(data.response_url),
        cancelUrl: queueUrl(data.cancel_url),
      };
    } catch {
      throw new SubmissionUncertain('供应商可能已接受任务，但任务凭据不完整，请人工核对');
    }
  },
  async status(ref) {
    const r = await request(ref.statusUrl);
    if (!r.ok) throw new Error('供应商状态暂不可用');
    const data = await r.json();
    if (data.status === 'COMPLETED') return 'complete';
    if (data.status === 'IN_QUEUE') return 'queued';
    if (data.status === 'IN_PROGRESS') return 'running';
    throw new Error('供应商状态无法识别');
  },
  async result(ref) {
    const r = await request(ref.resultUrl);
    if (!r.ok) throw new HttpError(502, `供应商生成失败（HTTP ${r.status}）`);
    const data = await r.json();
    need(typeof data.video?.url === 'string', 502, '供应商未返回有效视频');
    return data.video.url;
  },
  async cancel(ref) {
    const r = await request(ref.cancelUrl, 'PUT');
    if (r.status === 200) return true;
    if (r.status === 202 || r.status === 400) return false;
    throw new Error('取消结果尚未确认');
  },
};
// Seedance results come from Volcengine TOS/CDN (any region) or are proxied by the gateway.
export function seedanceMediaHost(host: string) {
  return (
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(volces\.com|volccdn\.com|volcengine\.com|byteimg\.com|bytecdn\.cn|zomio\.cn)$/.test(
      host,
    ) || host === 'zomio.cn'
  );
}
export function safeResultUrl(raw: string, service: 'fal' | 'seedance' = 'fal') {
  const u = new URL(raw);
  need(
    u.protocol === 'https:' &&
      (service === 'fal'
        ? u.hostname === 'fal.media' || u.hostname.endsWith('.fal.media')
        : seedanceMediaHost(u.hostname)) &&
      !u.username &&
      !u.password &&
      (!u.port || u.port === '443'),
    502,
    '结果地址不在供应商媒体白名单内',
  );
  return u;
}
export async function downloadResult(raw: string, service: 'fal' | 'seedance' = 'fal') {
  let u = safeResultUrl(raw, service);
  let response!: Response;
  // Follow at most 3 redirects, re-checking every hop against the allow list. No credentials.
  for (let hop = 0; ; hop++) {
    response = await fetch(u, { signal: AbortSignal.timeout(300000), redirect: 'manual' });
    const next = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && next && hop < 3) {
      await response.body?.cancel().catch(() => {});
      u = safeResultUrl(new URL(next, u).toString(), service);
      continue;
    }
    break;
  }
  need(response.ok && response.body, 502, `无法下载生成结果（HTTP ${response.status}）`);
  const length = Number(response.headers.get('content-length') || 0);
  need(length <= 1024 * 1024 * 1024, 413, '生成结果超过 1 GB');
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > 1024 * 1024 * 1024) throw new HttpError(413, '生成结果过大');
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts);
}
