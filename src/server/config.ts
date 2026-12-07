import path from 'node:path';
import { readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import type { VideoService, SeedanceVersion } from '../shared/types';
// Local single-process override only. Never persisted or returned to the browser.
// globalThis keeps a configured session stable across Next development module reloads.
const runtime = globalThis as typeof globalThis & {
  zomioVideoConfig?: {
    falKey?: string;
    paidEnabled?: boolean;
    provider?: VideoService;
    seedanceKey?: string;
    seedanceModel?: string;
    seedanceVersion?: SeedanceVersion;
  };
  zomioVideoConfigLock?: Promise<void>;
  zomioVideoConfigSaved?: boolean;
};
type Saved = NonNullable<typeof runtime.zomioVideoConfig>;
// Local mode only: optional "remember on this computer" file inside the git-ignored data dir.
const savedFile = () =>
  path.join(
    path.resolve(/*turbopackIgnore: true*/ process.env.DATA_DIR || './data'),
    'video-service.local.json',
  );
const localMode = () =>
  (process.env.RUNTIME_MODE || (process.env.DATABASE_URL ? 'production' : 'local')) === 'local';
if (!runtime.zomioVideoConfig && localMode() && process.env.NODE_ENV !== 'test') {
  try {
    const saved = JSON.parse(readFileSync(savedFile(), 'utf8')) as Saved;
    // An API address saved as the model ID makes every task fail with model_disabled.
    if (saved.seedanceModel && /:\/\/|\.(cn|com)(\/|$)|\/v\d+$/i.test(saved.seedanceModel))
      saved.seedanceModel = '';
    runtime.zomioVideoConfig = saved;
    runtime.zomioVideoConfigSaved = true;
  } catch {}
}
export function persistVideoConfig(remember: boolean) {
  if (!localMode() || process.env.NODE_ENV === 'test') return;
  try {
    if (!remember) {
      rmSync(savedFile(), { force: true });
      runtime.zomioVideoConfigSaved = false;
      return;
    }
    mkdirSync(path.dirname(savedFile()), { recursive: true });
    writeFileSync(savedFile(), JSON.stringify(runtime.zomioVideoConfig ?? {}), { mode: 0o600 });
    runtime.zomioVideoConfigSaved = true;
  } catch {
    runtime.zomioVideoConfigSaved = false;
  }
}
export const videoConfigRemembered = () => !!runtime.zomioVideoConfigSaved;
export function videoCredentialSource(): 'memory' | 'saved' | 'environment' | 'none' {
  if (!videoKey()) return 'none';
  const field = config.videoProvider === 'seedance' ? 'seedanceKey' : 'falKey';
  if (runtime.zomioVideoConfig?.[field] === undefined) return 'environment';
  return runtime.zomioVideoConfigSaved ? 'saved' : 'memory';
}
export const config = {
  mode: (process.env.RUNTIME_MODE || (process.env.DATABASE_URL ? 'production' : 'local')) as
    'production' | 'local',
  dataDir: path.resolve(/*turbopackIgnore: true*/ process.env.DATA_DIR || './data'),
  appUrl: process.env.APP_URL || 'http://localhost:3000',
  databaseUrl: process.env.DATABASE_URL,
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  get videoProvider(): VideoService {
    return (
      runtime.zomioVideoConfig?.provider ??
      (process.env.VIDEO_PROVIDER === 'fal' ? 'fal' : 'seedance')
    );
  },
  set videoProvider(value: VideoService) {
    (runtime.zomioVideoConfig ??= {}).provider = value;
  },
  get seedanceKey(): string {
    return runtime.zomioVideoConfig?.seedanceKey ?? process.env.ZOMIO_API_KEY ?? '';
  },
  set seedanceKey(value: string) {
    (runtime.zomioVideoConfig ??= {}).seedanceKey = value;
  },
  get seedanceModel(): string {
    const v = runtime.zomioVideoConfig?.seedanceModel ?? process.env.ZOMIO_SEEDANCE_MODEL ?? '';
    return /:\/\/|\.(cn|com)(\/|$)|\/v\d+$/i.test(v) ? '' : v;
  },
  set seedanceModel(value: string) {
    (runtime.zomioVideoConfig ??= {}).seedanceModel = value;
  },
  get seedanceVersion(): SeedanceVersion {
    return (
      runtime.zomioVideoConfig?.seedanceVersion ??
      (['1.0', '2.5'].includes(process.env.SEEDANCE_VERSION || '')
        ? (process.env.SEEDANCE_VERSION as SeedanceVersion)
        : '2.0')
    );
  },
  set seedanceVersion(value: SeedanceVersion) {
    (runtime.zomioVideoConfig ??= {}).seedanceVersion = value;
  },
  get falKey(): string {
    return runtime.zomioVideoConfig?.falKey ?? process.env.FAL_KEY ?? '';
  },
  set falKey(value: string) {
    (runtime.zomioVideoConfig ??= {}).falKey = value;
  },
  get paidEnabled(): boolean {
    return runtime.zomioVideoConfig?.paidEnabled ?? process.env.ENABLE_PAID_GENERATION === 'true';
  },
  set paidEnabled(value: boolean) {
    (runtime.zomioVideoConfig ??= {}).paidEnabled = value;
  },
  ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobe: process.env.FFPROBE_PATH || 'ffprobe',
  font:
    process.env.FONT_PATH ||
    (process.platform === 'win32'
      ? 'C:/Windows/Fonts/msyh.ttc'
      : '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'),
  generationConcurrency: Math.max(1, Math.min(10, Number(process.env.GENERATION_CONCURRENCY) || 2)),
  exportConcurrency: Math.max(1, Math.min(4, Number(process.env.EXPORT_CONCURRENCY) || 1)),
};
export function assertRuntime() {
  if (
    config.mode === 'local' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(new URL(config.appUrl).hostname)
  )
    throw new Error('Local runtime must only be used on localhost');
  if (config.mode === 'production' && !config.databaseUrl)
    throw new Error('DATABASE_URL is required');
}

// Local configuration changes and new generations share a process lock so a
// reference cannot be created between the rotation guard and credential change.
export async function withVideoConfigLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = runtime.zomioVideoConfigLock ?? Promise.resolve();
  let release!: () => void;
  runtime.zomioVideoConfigLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

export function videoKey(provider: VideoService = config.videoProvider): string {
  return provider === 'seedance' ? config.seedanceKey : config.falKey;
}
