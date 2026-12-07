import { it, expect, vi, afterEach } from 'vitest';
import { falProvider, SubmissionUncertain, downloadResult } from '../src/server/provider';
import { config } from '../src/server/config';
const input = {
  mode: 'text' as const,
  prompt: 'local contract test only',
  duration: 6,
  aspectRatio: '16:9' as const,
  clipStart: 0,
  preprocessor: 'depth' as const,
  strength: 0.8,
  consent: true,
};
config.falKey = 'test-only-not-real';
config.paidEnabled = true;
afterEach(() => vi.unstubAllGlobals());
it('treats a dropped submission as uncertain and never retries', async () => {
  const mock = vi.fn(async () => {
    throw new TypeError('network disconnected');
  });
  vi.stubGlobal('fetch', mock);
  await expect(falProvider.submit(input)).rejects.toBeInstanceOf(SubmissionUncertain);
  expect(mock).toHaveBeenCalledTimes(1);
});
it('treats upstream 5xx as uncertain without exposing its response', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('private upstream credential', { status: 503 })),
  );
  await expect(falProvider.submit(input)).rejects.toThrow('不确定');
});
it('releases only an explicit non-timeout preacceptance rejection', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('sensitive provider error', { status: 422 })),
  );
  try {
    await falProvider.submit(input);
    throw new Error('expected refusal');
  } catch (e) {
    expect(e).not.toBeInstanceOf(SubmissionUncertain);
    expect((e as Error).message).not.toContain('sensitive');
    expect((e as Error).message).toContain('422');
  }
});
it('rejects incomplete or attacker-controlled provider task references as uncertain', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        request_id: 'test',
        status_url: 'https://evil.test/status',
        response_url: 'https://queue.fal.run/result',
        cancel_url: 'https://queue.fal.run/cancel',
      }),
    ),
  );
  await expect(falProvider.submit(input)).rejects.toBeInstanceOf(SubmissionUncertain);
});
it('rejects oversized results before reading and checks redirects manually', async () => {
  const fetcher = vi.fn<typeof fetch>(
    async () =>
      new Response(new Uint8Array([1]), {
        headers: { 'content-length': String(1025 * 1024 * 1024) },
      }),
  );
  vi.stubGlobal('fetch', fetcher);
  await expect(downloadResult('https://fal.media/local-fixture')).rejects.toThrow('1 GB');
  expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
});
it('follows a redirect only to an allow-listed host', async () => {
  const hop = (location: string) =>
    new Response(null, { status: 302, headers: { location } });
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValueOnce(hop('https://v3.fal.media/ok')).mockResolvedValueOnce(new Response('ok')),
  );
  expect((await downloadResult('https://fal.media/a')).toString()).toBe('ok');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(hop('http://127.0.0.1/steal')));
  await expect(downloadResult('https://fal.media/a')).rejects.toThrow('白名单');
});
