import { beforeAll, it, expect, vi } from 'vitest';
import path from 'node:path';
process.env.RUNTIME_MODE = 'local';
process.env.DATA_DIR = path.resolve('data/model-' + Date.now());
process.env.APP_URL = 'http://localhost:3000';
process.env.ENABLE_PAID_GENERATION = 'false';
process.env.VIDEO_PROVIDER = 'seedance';
process.env.ZOMIO_API_KEY = 'synthetic-key-not-real-000';
process.env.ZOMIO_SEEDANCE_MODEL = 'doubao-seedance-2-5-260628';
const { config } = await import('../src/server/config');
const {
  selectableVideoModels,
  rememberVideoModels,
  resolveVideoModel,
  capabilitiesFor,
  videoModelList,
  refreshVideoModels,
} = await import('../src/server/video-service');
const fs = await import('node:fs/promises');
const admin = { id: 'admin-fixture', role: 'admin' } as never;
beforeAll(async () => {
  await fs.mkdir(path.resolve(process.env.DATA_DIR!), { recursive: true });
  config.seedanceKey = 'synthetic-key-not-real-000';
  config.seedanceModel = 'doubao-seedance-2-5-260628';
});
it('offers the configured model even before any probe, and rejects unknown ones', async () => {
  expect(await selectableVideoModels()).toEqual(['doubao-seedance-2-5-260628']);
  expect(await resolveVideoModel(undefined)).toBe('doubao-seedance-2-5-260628');
  expect(await resolveVideoModel('')).toBe('doubao-seedance-2-5-260628');
  await expect(resolveVideoModel('kling-4.0')).rejects.toThrow('所选视频模型不可用');
  await expect(resolveVideoModel('https://zhili.zomio.cn/v1')).rejects.toThrow('格式不正确');
});
it('remembers probed models and validates them per request', async () => {
  await rememberVideoModels(['kling-4.0', 'MiniMax-H3', 'https://bad.example/v1', 'kling-4.0']);
  const list = await selectableVideoModels();
  expect(list).toEqual(['doubao-seedance-2-5-260628', 'kling-4.0', 'MiniMax-H3']);
  expect(await resolveVideoModel('kling-4.0')).toBe('kling-4.0');
  // Capabilities follow the chosen model, not the configured default.
  const kling = capabilitiesFor('kling-4.0').find((c) => c.input === 'text')!;
  const seedance = capabilitiesFor('doubao-seedance-2-5-260628').find((c) => c.input === 'text')!;
  expect(kling.resolutions).toEqual(['720p', '1080p']);
  expect(seedance.durations.length).toBe(27);
  expect(seedance.resolutions).toContain('480p');
});
it('keeps hidden models hidden and adds only new ones on refresh', async () => {
  // Admin unticked MiniMax-H3 in the dialog.
  await rememberVideoModels(['kling-4.0'], ['MiniMax-H3']);
  await expect(resolveVideoModel('MiniMax-H3')).rejects.toThrow('所选视频模型不可用');
  const f = vi.fn(async () =>
    Response.json({
      data: [
        { id: 'kling-4.0' },
        { id: 'MiniMax-H3' },
        { id: 'doubao-seedance-2-0-pro' },
        { id: 'gpt-chat-model' },
      ],
    }),
  );
  vi.stubGlobal('fetch', f);
  try {
    const r = await refreshVideoModels(admin);
    expect(r.added).toBe(1);
    expect(r.models).toEqual([
      'doubao-seedance-2-5-260628',
      'kling-4.0',
      'doubao-seedance-2-0-pro',
    ]);
    expect((await videoModelList()).hidden).toEqual(['MiniMax-H3']);
    // A second refresh adds nothing and keeps the order stable.
    expect((await refreshVideoModels(admin)).added).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
  await expect(refreshVideoModels({ id: 'm', role: 'member' } as never)).rejects.toThrow(
    '仅管理员',
  );
});
it('re-ticking a hidden model removes it from the hidden list', async () => {
  await rememberVideoModels(['kling-4.0', 'MiniMax-H3'], ['MiniMax-H3', 'kling-9']);
  expect(await videoModelList()).toEqual({
    models: ['kling-4.0', 'MiniMax-H3'],
    hidden: ['kling-9'],
  });
});
it('a 2.0 model reports no video-reference capability while 2.5 does', () => {
  const inputs = (id: string) => capabilitiesFor(id).map((c) => c.input);
  expect(inputs('doubao-seedance-1-0-pro')).toEqual(['text', 'image']);
  expect(inputs('doubao-seedance-2-5-260628')).toContain('video');
});
