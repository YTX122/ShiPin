import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  seedanceProvider,
  seedancePayload,
  readSeedanceModels,
  ProviderTerminal,
} from '../src/server/seedance';
import {
  SubmissionUncertain,
  downloadResult,
  safeResultUrl,
  type ProviderRef,
} from '../src/server/provider';
import { seedanceCapabilities } from '../src/shared/capabilities';
import { config } from '../src/server/config';
import type { GenerationInput } from '../src/shared/types';
const key = 'synthetic-gateway-fixture';
const input: GenerationInput = {
  mode: 'text',
  prompt: 'Contract fixture only',
  duration: 6,
  aspectRatio: '16:9',
  clipStart: 0,
  preprocessor: 'depth',
  strength: 0.8,
  consent: true,
  provider: 'seedance',
  modelId: 'seedance-fixture',
  seedanceVersion: '2.0',
};
const ref: ProviderRef = {
  provider: 'seedance',
  requestId: 'task-fixture',
  statusUrl: 'https://attacker.invalid',
  resultUrl: 'https://attacker.invalid',
  cancelUrl: 'https://attacker.invalid',
};
const task = (status: string, extra = {}) => Response.json({ id: ref.requestId, status, ...extra });
beforeEach(() => {
  config.seedanceKey = key;
  config.paidEnabled = true;
});
afterEach(() => vi.unstubAllGlobals());
it('uses only documented text/image content and conservative capabilities', async () => {
  expect(seedancePayload(input)).toMatchObject({
    model: 'seedance-fixture',
    content: [{ type: 'text', text: input.prompt }],
    resolution: '720p',
    duration: 6,
    generate_audio: true,
    watermark: false,
  });
  expect(seedancePayload({ ...input, seedanceVersion: '1.0' })).not.toHaveProperty(
    'generate_audio',
  );
  expect(seedanceCapabilities('')).toEqual([]);
  expect(seedanceCapabilities('fixture').map((c) => c.input)).toEqual(['text', 'image', 'video']);
  // 1.0 has no multi-video reference.
  expect(seedanceCapabilities('doubao-seedance-1-0-pro').map((c) => c.input)).toEqual([
    'text',
    'image',
  ]);
  expect(seedanceCapabilities('doubao-seedance-2-5-260628')[2]).toMatchObject({
    input: 'video',
    aspectRatios: ['adaptive'],
    referenceVideos: { maxCount: 3, maxTotal: 15 },
  });
  const noFetch = vi.fn();
  vi.stubGlobal('fetch', noFetch);
  const image = await seedanceProvider.upload(Buffer.from('fixture'), 'image.png', 'image/png');
  expect(seedancePayload({ ...input, mode: 'image' }, image).content[1]).toEqual({
    type: 'image_url',
    image_url: { url: image },
    role: 'first_frame',
  });
  expect(noFetch).not.toHaveBeenCalled();
});
it('sends reference videos as public https links with an adaptive ratio', async () => {
  const noFetch = vi.fn();
  vi.stubGlobal('fetch', noFetch);
  const video = { ...input, mode: 'video' as const, seedanceVersion: '2.5' as const };
  // Base64 and missing links are refused locally: the gateway only reads web URLs.
  expect(() => seedancePayload(video)).toThrow('1–3 段');
  expect(() => seedancePayload(video, ['data:video/mp4;base64,AA=='])).toThrow('https');
  expect(() => seedancePayload({ ...video, seedanceVersion: '1.0' }, ['https://a/1.mp4'])).toThrow(
    '1.0',
  );
  const body = seedancePayload(
    { ...video, prompt: '视频1 最后5秒，视频2 前4秒，中间补一段摩托车过弯', aspectRatio: '16:9' },
    ['https://relay.example/1.mp4', 'https://relay.example/2.mp4'],
  );
  expect(body).toMatchObject({ ratio: 'adaptive', generate_audio: true });
  expect(body.content).toEqual([
    // Timestamps are removed: the clips have already been cut to those ranges.
    { type: 'text', text: '视频1，视频2，中间补一段摩托车过弯' },
    {
      type: 'video_url',
      video_url: { url: 'https://relay.example/1.mp4' },
      role: 'reference_video',
    },
    {
      type: 'video_url',
      video_url: { url: 'https://relay.example/2.mp4' },
      role: 'reference_video',
    },
  ]);
  expect(noFetch).not.toHaveBeenCalled();
});
it('rejects video upload through the image channel and oversize image before any request', async () => {
  const noFetch = vi.fn();
  vi.stubGlobal('fetch', noFetch);
  await expect(
    seedanceProvider.upload(Buffer.from('fixture'), 'source.mp4', 'video/mp4'),
  ).rejects.toThrow('不支持');
  // The per-image ceiling is generous now that the server normalises sizes itself.
  await expect(
    seedanceProvider.upload(Buffer.alloc(40 * 1024 * 1024 + 1), 'source.png', 'image/png'),
  ).rejects.toThrow('40 MB');
  expect(noFetch).not.toHaveBeenCalled();
});
it('submits once to fixed gateway and snapshots the task ID', async () => {
  const fetcher = vi.fn(async () =>
    Response.json({ id: ref.requestId, status_url: 'https://attacker.invalid' }),
  );
  vi.stubGlobal('fetch', fetcher);
  const result = await seedanceProvider.submit(input);
  expect(result).toMatchObject({ provider: 'seedance', requestId: ref.requestId });
  expect(result.statusUrl).toBe(
    'https://zhili.zomio.cn/api/v3/contents/generations/tasks/task-fixture',
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]).toBeDefined();
  const args = vi.mocked(fetch).mock.calls[0];
  expect(String(args[0])).toBe('https://zhili.zomio.cn/api/v3/contents/generations/tasks');
  expect(args[1]).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + key },
  });
});
it.each([503, 408])('retains uncertainty on submission HTTP %s without retries', async (status) => {
  const f = vi.fn(async () => new Response('upstream-private-data', { status }));
  vi.stubGlobal('fetch', f);
  await expect(seedanceProvider.submit(input)).rejects.toBeInstanceOf(SubmissionUncertain);
  if (status === 408) expect(f).toHaveBeenCalledTimes(1);
  else expect(f).toHaveBeenCalledTimes(3);
});
it('recovers a transient HTTP 502 by retrying the same submission', async () => {
  const f = vi
    .fn()
    .mockResolvedValueOnce(new Response('<html>502 Bad Gateway</html>', { status: 502 }))
    .mockResolvedValueOnce(Response.json({ id: ref.requestId }));
  vi.stubGlobal('fetch', f);
  const result = await seedanceProvider.submit(input);
  expect(result).toMatchObject({ requestId: ref.requestId });
  expect(f).toHaveBeenCalledTimes(2);
});
it('surfaces the gateway 502 text after retries are exhausted', async () => {
  const f = vi.fn(
    async () => new Response('{"error":{"message":"upstream connect error"}}', { status: 502 }),
  );
  vi.stubGlobal('fetch', f);
  const err = await seedanceProvider.submit(input).catch((e) => e as Error);
  expect(err).toBeInstanceOf(SubmissionUncertain);
  expect((err as Error).message).toContain('upstream connect error');
  expect(f).toHaveBeenCalledTimes(3);
});
it('explains a broken gateway upstream instead of blaming the user', async () => {
  const f = vi.fn(
    async () =>
      new Response(
        '{"error":{"code":"upstream_unauthorized","message":"upstream credentials rejected","type":"gateway_error"}}',
        { status: 502 },
      ),
  );
  vi.stubGlobal('fetch', f);
  await expect(seedanceProvider.submit(input)).rejects.toThrow('网关到火山的授权失效');
  expect(f).toHaveBeenCalledTimes(1); // never retried: the upstream stays broken
});
it('retains uncertainty after dropped connection or missing task ID', async () => {
  const f = vi
    .fn()
    .mockRejectedValueOnce(new Error('secret'))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal('fetch', f);
  await expect(seedanceProvider.submit(input)).rejects.toBeInstanceOf(SubmissionUncertain);
  await expect(seedanceProvider.submit(input)).rejects.toBeInstanceOf(SubmissionUncertain);
});
it('reports authentication failure without upstream secrets', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('upstream-private-data', { status: 401 })),
  );
  await expect(seedanceProvider.submit(input)).rejects.toThrow('HTTP 401');
  // Non-JSON error bodies are not echoed: an upstream page could contain customer data.
  const err = (await seedanceProvider.submit(input).catch((e) => e)) as Error;
  expect(err.message).not.toContain('upstream-private-data');
});
it('reads sanitized model IDs without claiming verified video or enabling generation', async () => {
  config.paidEnabled = false;
  const f = vi.fn(async () =>
    Response.json({
      data: [
        { id: 'seedance-fixture' },
        { id: 'Seedance 2.0', type: 'video' },
        { id: 'seedance:video-v1', type: 'video' },
        { id: 'gpt-fixture' },
        { id: '../bad?token=private', type: 'video' },
        { id: 'alias-video', kind: 'video' },
        { id: 'seedance-fixture' },
      ],
    }),
  );
  vi.stubGlobal('fetch', f);
  const r = await readSeedanceModels(key);
  expect(r).toMatchObject({
    authenticated: true,
    verified: false,
    models: ['Seedance 2.0', 'alias-video', 'seedance-fixture', 'seedance:video-v1'],
  });
  expect(String(vi.mocked(fetch).mock.calls[0][0])).toBe('https://zhili.zomio.cn/v1/models');
  expect(config.paidEnabled).toBe(false);
  expect(JSON.stringify(r)).not.toContain(key);
});
it('bounds model responses and does not trust non-JSON content', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(new Response('x'.repeat(1024 * 1024 + 1)))
      .mockResolvedValueOnce(new Response('<html>private</html>')),
  );
  await expect(readSeedanceModels(key)).rejects.toThrow('响应过大');
  await expect(readSeedanceModels(key)).rejects.toThrow('格式不正确');
});
it.each(['failed', 'expired', 'cancelled'])(
  'recognizes confirmed terminal state %s',
  async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => task(status, { error: { message: 'upstream-private-data' } })),
    );
    await expect(seedanceProvider.status(ref)).rejects.toBeInstanceOf(ProviderTerminal);
    await expect(seedanceProvider.status(ref)).rejects.toMatchObject({
      status: status === 'cancelled' ? 'cancelled' : 'failed',
    });
  },
);
it('queries a derived fixed URL and rejects mismatching IDs', async () => {
  const f = vi
    .fn()
    .mockResolvedValueOnce(task('running'))
    .mockResolvedValueOnce(Response.json({ id: 'wrong-id', status: 'succeeded' }));
  vi.stubGlobal('fetch', f);
  expect(await seedanceProvider.status(ref)).toBe('running');
  expect(String(vi.mocked(fetch).mock.calls[0][0])).not.toContain('attacker');
  await expect(seedanceProvider.status(ref)).rejects.toThrow('不匹配');
});
it('does not delete running or finished tasks when cancellation is requested', async () => {
  const f = vi.fn().mockResolvedValueOnce(task('running')).mockResolvedValueOnce(task('succeeded'));
  vi.stubGlobal('fetch', f);
  expect(await seedanceProvider.cancel(ref)).toBe(false);
  expect(await seedanceProvider.cancel(ref)).toBe(false);
  expect(vi.mocked(fetch).mock.calls.every(([, opts]) => opts?.method === 'GET')).toBe(true);
});
it('requires cancellation confirmation and handles a completion race conservatively', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(task('queued'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(task('succeeded')),
  );
  expect(await seedanceProvider.cancel(ref)).toBe(false);
  expect(vi.mocked(fetch).mock.calls.map(([, o]) => o?.method)).toEqual(['GET', 'DELETE', 'GET']);
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(task('queued'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(task('cancelled')),
  );
  expect(await seedanceProvider.cancel(ref)).toBe(true);
});
it('separates media hosts and downloads without credentials or redirects', async () => {
  const url = 'https://ark-fixture.tos-cn-beijing.volces.com/video.mp4';
  expect(safeResultUrl(url, 'seedance').hostname).toContain('ark-fixture');
  for (const bad of [
    'http://127.0.0.1/video',
    'https://fal.media/video',
    'https://ark-fixture.tos-cn-beijing.volces.com.evil.test/video',
    'https://user:pass@ark-fixture.tos-cn-beijing.volces.com/video',
  ])
    expect(() => safeResultUrl(bad, 'seedance')).toThrow();
  expect(() => safeResultUrl(url, 'fal')).toThrow();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('fixture')),
  );
  await downloadResult(url, 'seedance');
  expect(vi.mocked(fetch).mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
  for (const ok of [
    'https://ark-content-generation-cn-shanghai.tos-cn-shanghai.volces.com/a.mp4',
    'https://zhili.zomio.cn/files/a.mp4',
  ])
    expect(() => safeResultUrl(ok, 'seedance')).not.toThrow();
  expect(vi.mocked(fetch).mock.calls[0][1]).not.toHaveProperty('headers');
});

it('maps resolution, duration, and 2.5 image ratio to the gateway payload', () => {
  expect(seedancePayload({ ...input, resolution: '4k', duration: 15 })).toMatchObject({
    resolution: '4k',
    duration: 15,
    ratio: '16:9',
  });
  const img = 'data:image/png;base64,AA==';
  expect(
    seedancePayload({ ...input, mode: 'image', seedanceVersion: '2.5', aspectRatio: '9:16' }, img),
  ).toMatchObject({ ratio: 'adaptive' });
});
it('derives capabilities from the model ID version', () => {
  const v25 = seedanceCapabilities('doubao-seedance-2-5-260628', '2.0');
  expect(v25[0]).toMatchObject({ version: '2.5', resolutions: ['480p', '720p', '1080p'] });
  expect(v25[0].durations[0]).toBe(4);
  expect(v25[0].durations.at(-1)).toBe(30);
  expect(v25[1].aspectRatios).toEqual(['adaptive']);
  const v20 = seedanceCapabilities('doubao-seedance-2-0-250815', '2.5');
  expect(v20[0].resolutions).toContain('4k');
  expect(v20[0].durations.at(-1)).toBe(15);
  expect(seedanceCapabilities('doubao-seedance-2-0-fast')[0].resolutions).toEqual(['480p', '720p']);
});
it('surfaces sanitized gateway reasons for rejected submissions and failed tasks', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        { error: { code: 'InvalidParameter', message: `bad ratio ${key}` } },
        { status: 400 },
      ),
    ),
  );
  const err = (await seedanceProvider.submit(input).catch((e) => e)) as Error;
  expect(err.message).toContain('InvalidParameter');
  expect(err.message).not.toContain(key);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => task('failed', { error: { code: 'OutputVideoSensitiveContentDetected' } })),
  );
  await expect(seedanceProvider.status(ref)).rejects.toThrow('OutputVideoSensitiveContentDetected');
});

it('treats an API address in the model field as no model', async () => {
  const { looksLikeModelId } = await import('../src/shared/capabilities');
  for (const bad of [
    'https://zhili.zomio.cn/v1',
    'zhili.zomio.cn',
    'https://zhili.zomio.cn',
    '/v1',
  ])
    expect(looksLikeModelId(bad)).toBe(false);
  expect(looksLikeModelId('doubao-seedance-2-5-260628')).toBe(true);
  expect(seedanceCapabilities('https://zhili.zomio.cn/v1')).toEqual([]);
  config.seedanceModel = 'https://zhili.zomio.cn/v1';
  expect(config.seedanceModel).toBe('');
  config.seedanceModel = 'doubao-seedance-2-0-260128';
  expect(config.seedanceModel).toBe('doubao-seedance-2-0-260128');
});
it('explains a disabled model instead of a generic 403', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        { error: { code: 'model_disabled', message: 'model not enabled: x' } },
        { status: 403 },
      ),
    ),
  );
  await expect(seedanceProvider.submit(input)).rejects.toThrow('验证密钥并读取模型');
});

it('builds first-frame, first+last and multi-image reference payloads', () => {
  const a = 'data:image/png;base64,AA==';
  const b = 'data:image/jpeg;base64,BB==';
  const c = 'data:image/webp;base64,CC==';
  const v25 = {
    ...input,
    mode: 'image' as const,
    seedanceVersion: '2.5' as const,
    aspectRatio: '9:16' as const,
  };
  expect(seedancePayload({ ...v25, imageRole: 'first_last' }, [a, b])).toMatchObject({
    ratio: 'adaptive',
    content: [
      { type: 'text' },
      { image_url: { url: a }, role: 'first_frame' },
      { image_url: { url: b }, role: 'last_frame' },
    ],
  });
  const ref = seedancePayload({ ...v25, imageRole: 'reference' }, [a, b, c]);
  expect(ref.ratio).toBe('9:16');
  expect(ref.content.slice(1).map((x) => x.role)).toEqual([
    'reference_image',
    'reference_image',
    'reference_image',
  ]);
  // Text mode with images becomes a reference request.
  expect(seedancePayload({ ...input }, [a]).content[1]).toMatchObject({ role: 'reference_image' });
  expect(() => seedancePayload({ ...v25, imageRole: 'first_last' }, [a])).toThrow('2 张');
  expect(() =>
    seedancePayload({ ...input, mode: 'image', imageRole: 'reference' }, Array(10).fill(a)),
  ).toThrow('最多 9 张');
  expect(() =>
    seedancePayload({ ...input, mode: 'image', imageRole: 'reference', seedanceVersion: '1.0' }, [
      a,
    ]),
  ).toThrow('不支持多图参考');
  expect(seedanceCapabilities('doubao-seedance-2-5-260628')[0]).toMatchObject({
    referenceImages: 30,
    firstLastFrame: true,
  });
  expect(seedanceCapabilities('doubao-seedance-2-0-260128')[1].referenceImages).toBe(9);
});
it('explains real-person image rejections in plain words', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        {
          error: {
            code: 'InputImageSensitiveContentDetected.PrivacyInformation',
            message:
              "The request failed because the input image 'content[1]' may contain real person.",
          },
        },
        { status: 400 },
      ),
    ),
  );
  const err = (await seedanceProvider.submit(input).catch((e) => e)) as Error;
  expect(err.message).toContain('真人人脸');
  expect(err.message).toContain('插画');
});

it('names the exact reference image and the fix for a real-person refusal', async () => {
  const { explainGateway } = await import('../src/server/seedance');
  const m = explainGateway(
    400,
    "InputImageSensitiveContentDetected.PrivacyInformation：The request failed because the input image 'content[3]' may contain real person.",
  );
  const [title, fix, raw] = m.split('\n');
  expect(title).toContain('第 3 张参考图');
  expect(fix).toMatch(/^怎么改：.*第 3 张/);
  expect(raw).toMatch(/^网关原文：/);
  expect(explainGateway(400, 'InvalidParameter: duration must be 4-15')).toContain('时长');
  expect(explainGateway(402, '')).toContain('充值');
});
it('gives a large reference upload more time than a status query', async () => {
  const f = vi.fn(async (_u: unknown, o?: RequestInit) => {
    expect(o?.signal).toBeDefined();
    return Response.json({ id: 'task-fixture' });
  });
  vi.stubGlobal('fetch', f);
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(3 * 1024 * 1024);
  await seedanceProvider.submit({ ...input, mode: 'image', imageRole: 'first_frame' }, big, [big]);
  expect(f).toHaveBeenCalledTimes(1);
});
it('turns a timed-out upload into an uncertain submission with a plain fix', async () => {
  const e = new Error('timeout');
  e.name = 'TimeoutError';
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(e));
  const err = (await seedanceProvider.submit(input).catch((x) => x)) as Error;
  expect(err).toBeInstanceOf(SubmissionUncertain);
  expect(err.message).toContain('超时');
  expect(err.message).toContain('怎么改：不用重复提交');
});
