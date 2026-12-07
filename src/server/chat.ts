// Zomio gateway text models (OpenAI-compatible chat completions). Same key as Seedance.
// Fixed URLs, no client-chosen hosts; model IDs are checked against the live model list.
import { config } from './config';
import { db } from './db';
import { HttpError, need } from './errors';
import { gatewayReason } from './seedance';

const chatUrl = 'https://zhili.zomio.cn/v1/chat/completions';
const modelsUrl = 'https://zhili.zomio.cn/v1/models';

export interface ChatModel {
  id: string;
  name: string;
  vision: boolean;
  thinking: boolean;
  /** Effort levels the gateway accepts for this model (thinking_efforts), lowest first. */
  efforts?: string[];
  context: number | null;
  pinned: boolean;
  note: string;
  quota?: { percent: number; resetAt: string | null };
  disabled?: boolean;
}
// The models the user asked for, shown first. Notes describe how the page uses them.
export const PINNED: Record<string, string> = {
  'gpt-6.1-sol': '综合稳定，默认用它写完整分镜和拆解视频',
  'gpt-6.1-terra': '同代另一变体，固定开销偏大',
  'kimi-k3': '长上下文，网关按窗口限额',
  'qwen3.8-max': '默认开启思考，出字前会先想一会儿',
  'deepseek-v4.1-flash': '最快最省，默认用它优化提示词',
};
export const AUTO = { polish: 'deepseek-v4.1-flash', script: 'gpt-6.1-sol' };

type Cache = { at: number; models: ChatModel[] };
const g = globalThis as typeof globalThis & {
  zomioChatModels?: Cache;
  zomioChatQuota?: Map<string, { percent: number; resetAt: string | null }>;
};
const quotas = () => (g.zomioChatQuota ??= new Map());

export function chatKey() {
  return config.seedanceKey;
}

async function boundedText(r: Response, max = 2 * 1024 * 1024) {
  need(r.body, 502, '网关响应为空');
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      need(n <= max, 502, '网关响应过大');
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).toString('utf8');
}

/** Text models from the gateway (cached 10 minutes), pinned models first. */
export async function listChatModels(force = false): Promise<ChatModel[]> {
  const key = chatKey();
  need(
    key,
    503,
    '尚未配置 Zomio 网关密钥。请管理员在「配置视频服务」里填写，AI 编导和视频生成共用这把密钥。',
  );
  if (!force && g.zomioChatModels && Date.now() - g.zomioChatModels.at < 600_000)
    return withState(g.zomioChatModels.models);
  let r: Response;
  try {
    r = await fetch(modelsUrl, {
      headers: { Authorization: `Bearer ${key}` },
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new HttpError(502, '无法连接 Zomio 网关读取模型列表，请稍后重试');
  }
  need(r.ok, 502, `读取模型列表失败（HTTP ${r.status}）`);
  let data: { data?: unknown[] };
  try {
    data = JSON.parse(await boundedText(r));
  } catch {
    throw new HttpError(502, '网关模型列表格式不正确');
  }
  need(Array.isArray(data.data), 502, '网关未返回模型列表');
  const seen = new Set<string>();
  const models: ChatModel[] = [];
  for (const raw of data.data.slice(0, 500)) {
    const m = raw as Record<string, unknown>;
    if (m?.kind !== 'text' || typeof m.id !== 'string' || !/^[\w.:/-]{1,120}$/.test(m.id)) continue;
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const input = Array.isArray(m.input_modalities) ? m.input_modalities : [];
    models.push({
      id: m.id,
      name: m.id,
      vision: input.includes('image'),
      thinking: Array.isArray(m.thinking_efforts) && m.thinking_efforts.length > 0,
      efforts: Array.isArray(m.thinking_efforts)
        ? m.thinking_efforts.filter((x): x is string => typeof x === 'string')
        : undefined,
      context: typeof m.context_window === 'number' ? m.context_window : null,
      pinned: m.id in PINNED,
      note: PINNED[m.id] || '',
    });
  }
  const order = Object.keys(PINNED);
  models.sort((a, b) =>
    a.pinned !== b.pinned
      ? a.pinned
        ? -1
        : 1
      : a.pinned
        ? order.indexOf(a.id) - order.indexOf(b.id)
        : a.id.localeCompare(b.id),
  );
  g.zomioChatModels = { at: Date.now(), models };
  return withState(models);
}

export async function disabledModels(): Promise<string[]> {
  const [s] = await (
    await db()
  ).query<{ value: unknown }>("SELECT value FROM settings WHERE key='director_disabled_models'");
  return Array.isArray(s?.value) ? (s.value as string[]) : [];
}
async function withState(models: ChatModel[]) {
  const off = new Set(await disabledModels());
  return models.map((m) => ({ ...m, disabled: off.has(m.id), quota: quotas().get(m.id) }));
}

/** Resolves "auto" and validates the choice. Never trusts a client-supplied model ID. */
export async function pickModel(choice: string, task: 'polish' | 'script', needsVision: boolean) {
  const models = (await listChatModels()).filter((m) => !m.disabled);
  need(models.length, 503, '没有可用的文本模型：网关未开放，或都被管理员停用了');
  if (choice && choice !== 'auto') {
    const m = models.find((x) => x.id === choice);
    need(m, 400, `模型「${choice}」不可用（网关没有它，或已被管理员停用），请换一个或选「自动」`);
    need(!needsVision || m.vision, 400, `「${m.id}」不能看图，请换一个能看图的模型或选「自动」`);
    return m;
  }
  const want = AUTO[task];
  const ok = (m: ChatModel) => !needsVision || m.vision;
  return (
    models.find((m) => m.id === want && ok(m)) ||
    models.find((m) => m.pinned && ok(m)) ||
    models.find(ok) ||
    (() => {
      throw new HttpError(400, '没有能看图的可用模型');
    })()
  );
}

export type ChatPart =
  { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatPart[];
}
export interface StreamEvent {
  reasoning?: string;
  content?: string;
}
export interface StreamResult {
  finish: string | null;
  usage: { prompt: number; completion: number; reasoning: number } | null;
}

function explain(status: number, reason: string, model: string) {
  const [what, fix] =
    status === 401
      ? ['Zomio 网关密钥认证失败（HTTP 401）。', '请管理员在「配置视频服务」里更换有效密钥。']
      : status === 402
        ? ['网关余额或授信不足（HTTP 402）。', '到网关后台充值或核对授信。']
        : status === 403 || /model_disabled|not enabled/i.test(reason)
          ? [
              `网关没有给这把密钥开通「${model}」（HTTP ${status}）。`,
              '换一个模型，或到网关后台开通。',
            ]
          : status === 429
            ? [
                `「${model}」请求太频繁或本窗口额度用完了（HTTP 429）。`,
                '等一会儿再试，或换一个模型。',
              ]
            : status === 400
              ? ['网关拒绝了这次请求（HTTP 400）。', '图片太多或太大时减少附件；仍不行就换个模型。']
              : status === 0
                ? ['连不上 Zomio 网关，或网关太久没有响应。', '稍后重试；连续失败请检查网络。']
                : [`网关出错（HTTP ${status}）。`, '稍后重试，或换一个模型。'];
  return `${what}\n怎么改：${fix}${reason ? '\n网关原文：' + reason : ''}`;
}

/** Streams one completion. Calls onDelta for every reasoning/content piece. */
/**
 * Thinking budget to ask for. Measured 2026-11-11: with no reasoning_effort, gpt-6.1-sol given
 * contact sheets thinks silently for > 60 s and the gateway answers 502 upstream_connect_failed at
 * ~66 s; with "low" the first token comes in 15–18 s. Heavy (multi-image) turns therefore ask for
 * the lowest non-"none" level the model lists; text-only turns keep the model default.
 */
export function effortFor(model: string, heavy: boolean): string | undefined {
  if (!heavy || process.env.DIRECTOR_EFFORT === 'default') return undefined;
  const levels = g.zomioChatModels?.models.find((m) => m.id === model)?.efforts;
  if (!levels?.length) return undefined;
  const want = process.env.DIRECTOR_EFFORT || 'low';
  return levels.includes(want) ? want : levels.find((x) => x !== 'none');
}

export async function streamChat(
  model: string,
  messages: ChatMessage[],
  onDelta: (e: StreamEvent) => void,
  signal: AbortSignal,
  maxTokens = 16000,
  effort?: string,
): Promise<StreamResult> {
  const key = chatKey();
  need(key, 503, '尚未配置 Zomio 网关密钥');
  const body = JSON.stringify({
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: maxTokens,
    ...(effort ? { reasoning_effort: effort } : {}),
  });
  // Idle timer: thinking models can be silent for a while before the first token.
  const idle = new AbortController();
  let timer = setTimeout(() => idle.abort(), 120_000);
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), 90_000);
  };
  let r: Response;
  try {
    r = await fetch(chatUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.any([signal, idle.signal, AbortSignal.timeout(600_000)]),
    });
  } catch (e) {
    clearTimeout(timer);
    if (signal.aborted) throw e;
    throw new HttpError(502, explain(0, '', model));
  }
  if (!r.ok) {
    clearTimeout(timer);
    let reason = '';
    try {
      reason = gatewayReason(JSON.parse(await boundedText(r, 64 * 1024)));
    } catch {}
    throw new HttpError(502, explain(r.status, reason, model));
  }
  need(r.body, 502, '网关响应为空');
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let total = 0;
  const result: StreamResult = { finish: null, usage: null };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bump();
      total += value.length;
      need(total <= 8 * 1024 * 1024, 502, '回复过长，已停止');
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }
        if (chunk.error) throw new HttpError(502, explain(500, gatewayReason(chunk), model));
        const choice = (chunk.choices as Record<string, unknown>[] | undefined)?.[0];
        const delta = (choice?.delta || {}) as Record<string, unknown>;
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === 'string' && reasoning) onDelta({ reasoning });
        if (typeof delta.content === 'string' && delta.content) onDelta({ content: delta.content });
        if (typeof choice?.finish_reason === 'string') result.finish = choice.finish_reason;
        const u = chunk.usage as Record<string, unknown> | undefined;
        if (u) {
          result.usage = {
            prompt: Number(u.prompt_tokens) || 0,
            completion: Number(u.completion_tokens) || 0,
            reasoning:
              Number((u.completion_tokens_details as Record<string, unknown>)?.reasoning_tokens) ||
              0,
          };
          const q = u.quota as Record<string, unknown> | undefined;
          if (q && typeof q.percent === 'number')
            quotas().set(model, {
              percent: q.percent,
              resetAt: q.reset_at ? new Date(Number(q.reset_at) * 1000).toISOString() : null,
            });
        }
      }
    }
  } catch (e) {
    if (idle.signal.aborted && !signal.aborted)
      throw new HttpError(502, explain(0, '超过 90 秒没有新内容', model));
    throw e;
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
  return result;
}
