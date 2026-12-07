import { z } from 'zod';
import {
  config,
  videoKey,
  videoCredentialSource,
  withVideoConfigLock,
  persistVideoConfig,
  videoConfigRemembered,
} from './config';
import { db, audit } from './db';
import { passwordMatches, rateLimit } from './auth';
import { need } from './errors';
import {
  capabilities,
  videoCapabilitiesFor,
  videoVendorLabel,
  looksLikeModelId,
} from '../shared/capabilities';
import { readSeedanceModels } from './seedance';
import type { User, VideoServiceSettings } from '../shared/types';
export const currentCapabilities = () =>
  config.videoProvider === 'seedance'
    ? videoCapabilitiesFor(config.seedanceModel, config.seedanceVersion)
    : capabilities;
/** Capabilities for a specific model: a per-task choice, or the configured default. */
export const capabilitiesFor = (modelId?: string | null) =>
  config.videoProvider !== 'seedance'
    ? capabilities
    : videoCapabilitiesFor(modelId || config.seedanceModel, config.seedanceVersion);
const MODELS_KEY = 'video_models';
const ids = (v: unknown, max: number) =>
  Array.isArray(v)
    ? [
        ...new Set(
          v.filter(
            (m): m is string => typeof m === 'string' && m.length <= 160 && looksLikeModelId(m),
          ),
        ),
      ].slice(0, max)
    : [];
/**
 * The admin-curated model list: `models` are shown in every picker (create page, skill editor),
 * `hidden` are gateway models the admin unticked, so an automatic refresh does not bring them back.
 * Stored in the database (not the credential file): model IDs are not secrets and survive restarts.
 */
export async function videoModelList(): Promise<{ models: string[]; hidden: string[] }> {
  const [row] = await (
    await db()
  ).query<{ value: { models?: unknown; hidden?: unknown } }>(
    'SELECT value FROM settings WHERE key=$1',
    [MODELS_KEY],
  );
  return { models: ids(row?.value?.models, 200), hidden: ids(row?.value?.hidden, 500) };
}
export async function knownVideoModels(): Promise<string[]> {
  if (config.videoProvider !== 'seedance') return [];
  return (await videoModelList()).models;
}
export async function rememberVideoModels(models: string[], hidden?: string[]) {
  const keep = hidden ?? (await videoModelList()).hidden;
  const clean = ids(models, 200);
  await (
    await db()
  ).query(
    'INSERT INTO settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',
    [
      MODELS_KEY,
      JSON.stringify({
        models: clean,
        hidden: ids(keep, 500).filter((m) => !clean.includes(m)),
        at: new Date().toISOString(),
      }),
    ],
  );
}
/** Selectable models: the default first, then the curated list. */
export async function selectableVideoModels(): Promise<string[]> {
  if (config.videoProvider !== 'seedance') return [];
  return [...new Set([config.seedanceModel, ...(await knownVideoModels())].filter(Boolean))];
}
const filler = globalThis as typeof globalThis & { zomioModelAutofill?: Promise<void> };
/**
 * First run after a key is configured: nobody has curated a list yet, so fill it once from the
 * gateway in the background. Only when no list was ever saved; never overrides the admin's choice.
 */
export function autoFillVideoModels() {
  // Tests stub fetch and count calls; the background read would make them flaky.
  if (process.env.NODE_ENV === 'test') return;
  if (config.videoProvider !== 'seedance' || !config.seedanceKey || filler.zomioModelAutofill)
    return;
  filler.zomioModelAutofill = (async () => {
    const [row] = await (
      await db()
    ).query('SELECT 1 FROM settings WHERE key=$1', [MODELS_KEY]);
    if (row) return;
    const result = await readSeedanceModels(config.seedanceKey);
    if (result.models.length) await rememberVideoModels(result.models, []);
  })().catch(() => {
    // Offline or a bad key: let a later page load try again.
    filler.zomioModelAutofill = undefined;
  });
}
/**
 * Re-read the gateway's model list with the key already stored on the server and merge it into
 * the curated list: new models are added, models the admin hid stay hidden, manual entries stay.
 * Read-only (GET /v1/models), never submits a generation, never needs the key in the browser.
 */
export async function refreshVideoModels(u: User) {
  need(u.role === 'admin', 403, '仅管理员可刷新模型列表');
  need(config.videoProvider === 'seedance', 400, '当前视频服务不是火山 Seedance');
  need(config.seedanceKey, 400, '还没有配置 Zomio 网关密钥');
  await rateLimit('video-models:' + u.id);
  const result = await readSeedanceModels(config.seedanceKey);
  const { models, hidden } = await videoModelList();
  const merged = [...new Set([...models, ...result.models.filter((m) => !hidden.includes(m))])];
  await rememberVideoModels(merged, hidden);
  return {
    models: await selectableVideoModels(),
    added: merged.length - models.length,
    message: result.message,
  };
}
/** Rejects an unknown model instead of silently billing a different one. */
export async function resolveVideoModel(requested?: string | null): Promise<string> {
  if (config.videoProvider !== 'seedance') return '';
  const model = (requested || '').trim() || config.seedanceModel;
  need(model, 400, '请先配置或选择一个火山视频模型');
  need(looksLikeModelId(model), 400, '视频模型 ID 格式不正确');
  const allowed = await selectableVideoModels();
  need(
    allowed.includes(model),
    400,
    '所选视频模型不可用：它已不在可选清单里（可能被管理员移除），请在创作页「视频模型」下拉里重新选择',
  );
  return model;
}
export const providerLabel = () =>
  config.videoProvider === 'seedance'
    ? `${videoVendorLabel(config.seedanceModel)}（Zomio 网关）`
    : 'fal.ai';
export async function videoServiceState(): Promise<VideoServiceSettings> {
  const [s] = await (
    await db()
  ).query<{ value: boolean }>("SELECT value FROM settings WHERE key='generation_paused'");
  const list = await videoModelList();
  return {
    provider: config.videoProvider,
    modelId: config.seedanceModel,
    models: list.models,
    hiddenModels: list.hidden,
    seedanceVersion: config.seedanceVersion,
    configured: !!videoKey(),
    enabled: config.paidEnabled,
    paused: !!s?.value,
    editable: config.mode === 'local',
    source: videoCredentialSource(),
    remembered: videoConfigRemembered(),
    verified: false,
  };
}
const fields = {
  provider: z.enum(['fal', 'seedance']),
  password: z.string().min(1).max(128),
  apiKey: z.string().trim().max(4096).optional(),
};
const settingsSchema = z
  .object({
    ...fields,
    enabled: z.boolean(),
    confirmPaid: z.boolean().default(false),
    remember: z.boolean().default(false),
    clear: z.boolean().default(false),
    modelId: z
      .string()
      .trim()
      .max(160)
      .refine(
        (value) =>
          value.length > 0 &&
          !/[\u0000-\u001F\u007F]/.test(value) &&
          /^[\p{L}\p{N}._:/ -]+$/u.test(value),
        '模型 ID 格式不正确',
      )
      .refine(
        (value) => looksLikeModelId(value),
        '这里填模型 ID（例如 doubao-seedance-2-5-260628），不是 API 地址。请点「验证密钥并读取模型」后从列表里选',
      )
      .optional(),
    seedanceVersion: z.enum(['1.0', '2.0', '2.5']).optional(),
    // The curated picker list. Omitted = keep the saved list untouched.
    models: z.array(z.string().trim().max(160)).max(200).optional(),
    hiddenModels: z.array(z.string().trim().max(160)).max(500).optional(),
  })
  .strict();
async function authorize(req: Request, u: User, password: string) {
  need(config.mode === 'local', 403, '正式部署请通过服务端环境变量配置 Web 与 Worker');
  need(
    ['localhost', '127.0.0.1', '[::1]'].includes(new URL(req.url).hostname),
    403,
    '配置弹窗仅限本机回环地址使用',
  );
  await rateLimit('video-config:' + u.id);
  const [account] = await (
    await db()
  ).query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id=$1', [u.id]);
  need(
    account && (await passwordMatches(password, account.password_hash)),
    403,
    '管理员密码不正确',
  );
}
function validateKey(key: string, provider: 'fal' | 'seedance') {
  need(key.length >= 12 && !/\s/.test(key), 400, '密钥格式不正确');
  if (provider === 'fal')
    need(
      !key.startsWith('sk-'),
      400,
      '请填写 fal.ai 独立密钥；网关密钥只用于火山 Seedance（Zomio 网关）',
    );
}
export async function probeVideoModels(req: Request, u: User, raw: unknown) {
  const p = z
    .object({ ...fields, provider: z.literal('seedance') })
    .strict()
    .parse(raw);
  await authorize(req, u, p.password);
  const key = p.apiKey || config.seedanceKey;
  need(key, 400, '请先填写 Zomio 网关密钥');
  validateKey(key, 'seedance');
  // Read-only authentication, never submits generation, never saves candidate credentials.
  // The list is only a proposal here; the admin ticks models and saves them with the config.
  return readSeedanceModels(key);
}
export async function configureVideoService(req: Request, u: User, raw: unknown) {
  const p = settingsSchema.parse(raw);
  await authorize(req, u, p.password);
  need(!p.clear || (!p.enabled && !p.apiKey), 400, '清除凭据时必须关闭生成且不提交新密钥');
  if (p.apiKey) validateKey(p.apiKey, p.provider);
  need(!p.enabled || p.confirmPaid, 400, '启用前必须确认供应商可能产生费用');
  return withVideoConfigLock(async () => {
    const key = videoKey(p.provider);
    const model = p.modelId ?? config.seedanceModel;
    const version = p.seedanceVersion ?? config.seedanceVersion;
    need(!p.enabled || !!(p.apiKey || key), 400, '请先填写所选视频服务的密钥');
    need(
      !p.enabled || p.provider !== 'seedance' || !!model,
      400,
      '请先选择或填写账号可用的火山视频模型 ID',
    );
    // Only a new key or service blocks on running tasks. The default model is free to change:
    // every task snapshots its own model ID at submission, so in-flight work is unaffected.
    const changed =
      p.clear || (!!p.apiKey && p.apiKey !== key) || p.provider !== config.videoProvider;
    if (changed) {
      const [active] = await (
        await db()
      ).query<{ n: string }>(
        "SELECT count(*) AS n FROM tasks WHERE kind='generation' AND status NOT IN ('succeeded','failed','cancelled')",
      );
      need(
        Number(active.n) === 0,
        409,
        '仍有未完成或待核实的生成任务，请先核对处理后再更换服务、模型或密钥',
      );
    }
    await audit(u.id, 'video_service.configure', {
      provider: p.provider,
      enabled: p.enabled,
      keyChanged: changed,
      cleared: p.clear,
      storage: p.remember && !p.clear ? 'local-file' : 'process-memory',
    });
    if (p.provider === 'seedance') {
      if (p.clear) config.seedanceKey = '';
      else if (p.apiKey) config.seedanceKey = p.apiKey;
      config.seedanceModel = model;
      config.seedanceVersion = version;
    } else {
      if (p.clear) config.falKey = '';
      else if (p.apiKey) config.falKey = p.apiKey;
    }
    config.videoProvider = p.provider;
    config.paidEnabled = p.enabled;
    persistVideoConfig(p.remember && !p.clear);
    if (p.provider === 'seedance' && (p.models || p.hiddenModels)) {
      const saved = await videoModelList();
      const list = p.models ?? saved.models;
      // The default model is always selectable, even if it was not ticked.
      await rememberVideoModels(
        model && !list.includes(model) ? [model, ...list] : list,
        p.hiddenModels ?? saved.hidden,
      );
    }
    return videoServiceState();
  });
}
