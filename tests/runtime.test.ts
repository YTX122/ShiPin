import { beforeAll, describe, it, expect, vi } from 'vitest';
import path from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
// Relay bucket double: records uploaded reference clips instead of calling S3.
const relay = vi.hoisted(() => ({
  ready: false,
  uploads: [] as Buffer[],
  deleted: [] as string[],
}));
vi.mock('../src/server/relay', async (orig) => ({
  ...(await orig<typeof import('../src/server/relay')>()),
  relayReady: () => relay.ready,
  relayUpload: async (file: string) => {
    relay.uploads.push(await (await import('node:fs/promises')).readFile(file));
    const n = relay.uploads.length;
    return { key: `k${n}`, url: `https://relay.example/clip-${n}.mp4?X-Amz-Signature=x` };
  },
  relayDelete: async (keys: string[]) => {
    relay.deleted.push(...keys);
  },
}));
process.env.RUNTIME_MODE = 'local';
process.env.DATA_DIR = path.resolve('data/tests-' + Date.now());
process.env.APP_URL = 'http://localhost:3000';
process.env.ENABLE_PAID_GENERATION = 'false';
process.env.FAL_KEY = '';
process.env.VIDEO_PROVIDER = 'fal';
process.env.ZOMIO_API_KEY = '';
const { handle } = await import('../src/server/api');
const { db, id, now } = await import('../src/server/db');
const { config } = await import('../src/server/config');
const { newTask, settle, processTask, cancelTask, recoverStale } =
  await import('../src/server/tasks');
const { SubmissionUncertain } = await import('../src/server/provider');
const { HttpError } = await import('../src/server/errors');
const { run, inspect } = await import('../src/server/media');
const { emptyTimeline } = await import('../src/shared/timeline');
let admin = '',
  member = '',
  aid = '',
  uid = '',
  assetId = '';
let fixture: Buffer;
let videoIds: string[] = [];
const input = {
  mode: 'text',
  prompt: '森林中的晨光缓慢移动',
  duration: 6,
  aspectRatio: '16:9',
  clipStart: 0,
  preprocessor: 'depth',
  strength: 0.8,
  consent: true,
};
async function request(
  route: string,
  method = 'GET',
  data?: unknown,
  cookie = '',
  extra: Record<string, string> = {},
) {
  const headers: Record<string, string> = {
    Origin: 'http://localhost:3000',
    'x-zomio-request': '1',
    ...extra,
  };
  if (cookie) headers.Cookie = cookie;
  const form = data instanceof FormData;
  if (data && !form) headers['Content-Type'] = 'application/json';
  return handle(
    new Request('http://localhost:3000/api/' + route, {
      method,
      headers,
      body: data ? ((form ? data : JSON.stringify(data)) as BodyInit) : undefined,
    }),
  );
}
const cookie = (r: Response) => r.headers.get('set-cookie')!.split(';')[0];
const mock = () => ({
  submit: vi.fn(async () => {
    throw new SubmissionUncertain('test submission uncertain');
  }),
  upload: vi.fn(async () => ''),
  status: vi.fn(async () => 'complete' as const),
  result: vi.fn(async () => {
    throw new Error('expired fixture result');
  }),
  cancel: vi.fn(async () => true),
});
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Outbound network is prohibited in tests');
    }),
  );
  const d = await db();
  await mkdir(config.dataDir, { recursive: true });
  const file = path.join(config.dataDir, 'local-test-pattern.mp4');
  await run(config.ffmpeg, [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=25',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000',
    '-t',
    '1',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    file,
  ]);
  fixture = await readFile(file);
  const r = await request('auth/setup', 'POST', {
    email: 'admin@example.test',
    password: 'local-testing-password-123',
    name: '测试管理员',
  });
  expect(r.status).toBe(201);
  admin = cookie(r);
  aid = (await (await request('auth/me', 'GET', undefined, admin)).json()).user.id;
});
describe.sequential('accounts and ownership', () => {
  it('refuses anonymous access and cross-origin mutation', async () => {
    expect((await request('assets')).status).toBe(401);
    expect(
      (await request('projects', 'POST', {}, admin, { Origin: 'https://evil.test' })).status,
    ).toBe(403);
    expect(
      (
        await request('auth/setup', 'POST', {
          email: 'x@example.test',
          password: 'local-testing-password',
        })
      ).status,
    ).toBe(409);
  });
  it('creates a single-use invitation and member with zero quota', async () => {
    const r = await request('admin/invitations', 'POST', {}, admin);
    const { invite } = await r.json();
    const reg = await request('auth/register', 'POST', {
      email: 'member@example.test',
      password: 'member-testing-password-123',
      invite,
    });
    expect(reg.status).toBe(201);
    member = cookie(reg);
    const me = await (await request('auth/me', 'GET', undefined, member)).json();
    uid = me.user.id;
    expect(me.user.quota).toBe(0);
    expect((await request('admin/overview', 'GET', undefined, member)).status).toBe(403);
    expect(
      (
        await request('auth/register', 'POST', {
          email: 'other@example.test',
          password: 'member-testing-password-123',
          invite,
        })
      ).status,
    ).toBe(400);
  });
  it('rejects expired invitations', async () => {
    const { invite } = await (await request('admin/invitations', 'POST', {}, admin)).json();
    await (
      await db()
    ).query('UPDATE invitations SET expires_at=$1 WHERE used_by IS NULL', [
      new Date(Date.now() - 1000).toISOString(),
    ]);
    expect(
      (
        await request('auth/register', 'POST', {
          email: 'expired@example.test',
          password: 'member-testing-password-123',
          invite,
        })
      ).status,
    ).toBe(400);
  });
  it('isolates projects and detects stale revisions', async () => {
    const { project } = await (
      await request('projects', 'POST', { timeline: emptyTimeline() }, admin)
    ).json();
    expect((await request('projects/' + project.id, 'GET', undefined, member)).status).toBe(404);
    expect(
      (
        await request(
          'projects/' + project.id,
          'PUT',
          { timeline: project.timeline, revision: project.revision + 1 },
          admin,
        )
      ).status,
    ).toBe(409);
  });
  it('validates actual media and protects range downloads', async () => {
    await expect(inspect(Buffer.from('not a real mp4'))).rejects.toThrow();
    const form = new FormData();
    form.append(
      'file',
      new File([new Uint8Array(fixture)], 'local-test.mp4', { type: 'video/mp4' }),
    );
    const r = await request('assets', 'POST', form, admin);
    expect(r.status).toBe(201);
    const data = await r.json();
    assetId = data.asset.id;
    expect((await request('assets/' + assetId + '/content', 'GET', undefined, member)).status).toBe(
      404,
    );
    const partial = await request('assets/' + assetId + '/content', 'GET', undefined, admin, {
      Range: 'bytes=0-99',
    });
    expect(partial.status).toBe(206);
    expect((await partial.arrayBuffer()).byteLength).toBe(100);
    expect(
      (
        await request('assets/' + assetId + '/content', 'GET', undefined, admin, {
          Range: 'bytes=999999999-',
        })
      ).status,
    ).toBe(416);
  });
  it('does not expose secrets or supplier URLs in API configuration', async () => {
    const r = await (await request('providers', 'GET', undefined, admin)).json();
    expect(r.configured).toBe(false);
    expect(r.verified).toBe(false);
    expect(JSON.stringify(r)).not.toMatch(/Authorization|test-only-not-real/);
  });
});
describe.sequential('local admin credential configuration without provider requests', () => {
  const secret = 'test-only-fal-config-not-real';
  const password = 'local-testing-password-123';
  it('restricts credential settings to authenticated admins and exact origin', async () => {
    expect((await request('admin/video-service')).status).toBe(401);
    expect((await request('admin/video-service', 'GET', undefined, member)).status).toBe(403);
    expect(
      (await request('admin/video-service', 'PATCH', {}, admin, { Origin: 'https://evil.test' }))
        .status,
    ).toBe(403);
    const s = await (await request('admin/video-service', 'GET', undefined, admin)).json();
    expect(s).toMatchObject({ configured: false, enabled: false, editable: true, source: 'none' });
  });
  it('requires admin reauthentication, independent provider key and cost confirmation', async () => {
    const patch = (data: unknown) => request('admin/video-service', 'PATCH', data, admin);
    expect(
      (await patch({ provider: 'fal', password: 'wrong', apiKey: secret, enabled: false })).status,
    ).toBe(403);
    expect(
      (await patch({ provider: 'fal', password, apiKey: 'sk-' + 'x'.repeat(24), enabled: false }))
        .status,
    ).toBe(400);
    expect((await patch({ provider: 'fal', password, apiKey: secret, enabled: true })).status).toBe(
      400,
    );
    expect(config.falKey).toBe('');
  });
  it('stores in memory only, redacts state and audits, and can disable and clear', async () => {
    const changed = await request(
      'admin/video-service',
      'PATCH',
      {
        provider: 'fal',
        password,
        apiKey: secret,
        enabled: true,
        confirmPaid: true,
      },
      admin,
    );
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({
      configured: true,
      enabled: true,
      source: 'memory',
      verified: false,
    });
    expect(config.falKey).toBe(secret);
    const publicState = await (await request('providers', 'GET', undefined, admin)).text();
    const settings = await (await request('admin/video-service', 'GET', undefined, admin)).text();
    const audits = JSON.stringify(await (await db()).query('SELECT detail FROM audit'));
    for (const value of [publicState, settings, audits]) {
      expect(value).not.toContain(secret);
      expect(value).not.toContain(password);
    }
    expect(
      (
        await request(
          'admin/video-service',
          'PATCH',
          {
            provider: 'fal',
            password,
            enabled: false,
            clear: true,
          },
          admin,
        )
      ).status,
    ).toBe(200);
    expect(config.falKey).toBe('');
    expect(config.paidEnabled).toBe(false);
    expect(await (await db()).query("SELECT id FROM tasks WHERE kind='generation'")).toHaveLength(
      0,
    );
  });
  it('rejects browser configuration in production mode', async () => {
    config.mode = 'production';
    try {
      expect(
        (
          await request(
            'admin/video-service',
            'PATCH',
            {
              provider: 'fal',
              password,
              apiKey: secret,
              enabled: false,
            },
            admin,
          )
        ).status,
      ).toBe(403);
    } finally {
      config.mode = 'local';
    }
  });
});
describe.sequential('atomic quota and task recovery using test doubles only', () => {
  beforeAll(async () => {
    config.falKey = 'test-only-not-real';
    config.paidEnabled = true;
    await (await db()).query('UPDATE users SET quota=1 WHERE id=$1', [uid]);
  });
  it('reserves once for concurrent identical submissions', async () => {
    const rows = await Promise.all(
      Array.from({ length: 4 }, () => newTask(uid, 'generation', input, 'same-request-0001')),
    );
    expect(new Set(rows.map((x) => x.id)).size).toBe(1);
    const [u] = await (
      await db()
    ).query<{ reserved: number }>('SELECT reserved FROM users WHERE id=$1', [uid]);
    expect(u.reserved).toBe(1);
    const ledger = await (
      await db()
    ).query('SELECT * FROM quota_ledger WHERE task_id=$1', [rows[0].id]);
    expect(ledger).toHaveLength(1);
    await expect(newTask(uid, 'generation', input, 'different-key-0001')).rejects.toThrow();
    await settle(rows[0].id, 'failed');
    await settle(rows[0].id, 'failed');
  });
  it('keeps reservation after ambiguous submission and never resubmits on refresh', async () => {
    const t = await newTask(uid, 'generation', input, 'uncertain-key-0001');
    const p = mock();
    await processTask(t.id, p);
    await processTask(t.id, p);
    expect(p.submit).toHaveBeenCalledTimes(1);
    const [state] = await (
      await db()
    ).query<{ status: string; quota_reserved: boolean }>('SELECT * FROM tasks WHERE id=$1', [t.id]);
    expect(state.status).toBe('uncertain');
    expect(state.quota_reserved).toBe(true);
    expect((await newTask(uid, 'generation', input, 'uncertain-key-0001')).id).toBe(t.id);
    await settle(t.id, 'failed');
  });
  it('releases on explicit pre-acceptance refusal and queued cancellation', async () => {
    const t = await newTask(uid, 'generation', input, 'refused-key-0001');
    const p = mock();
    p.submit.mockRejectedValueOnce(new HttpError(502, 'explicit rejection'));
    await processTask(t.id, p);
    expect(
      (await (await db()).query<{ status: string }>('SELECT * FROM tasks WHERE id=$1', [t.id]))[0]
        .status,
    ).toBe('failed');
    const c = await newTask(uid, 'generation', input, 'cancel-key-0001');
    await cancelTask(uid, c.id);
    const p2 = mock();
    await processTask(c.id, p2);
    expect(p2.submit).not.toHaveBeenCalled();
    expect(
      (await (await db()).query<{ status: string }>('SELECT * FROM tasks WHERE id=$1', [c.id]))[0]
        .status,
    ).toBe('cancelled');
  });
  it('recovers existing provider IDs without paid resubmission on expired result', async () => {
    const t = await newTask(uid, 'generation', input, 'resume-key-0001');
    const ref = {
      requestId: 'fixture',
      statusUrl: 'https://queue.fal.run/status',
      resultUrl: 'https://queue.fal.run/result',
      cancelUrl: 'https://queue.fal.run/cancel',
    };
    await (
      await db()
    ).query("UPDATE tasks SET provider_id=$2,status='running' WHERE id=$1", [
      t.id,
      JSON.stringify(ref),
    ]);
    const p = mock();
    await processTask(t.id, p);
    expect(p.submit).not.toHaveBeenCalled();
    expect(p.status).toHaveBeenCalledTimes(1);
    expect(
      (await (await db()).query<{ status: string }>('SELECT * FROM tasks WHERE id=$1', [t.id]))[0]
        .status,
    ).toBe('uncertain');
    await settle(t.id, 'failed');
  });
  it('blocks credential rotation while a generation task is unresolved', async () => {
    const task = await newTask(uid, 'generation', input, 'config-rotation-guard-0001');
    const r = await request(
      'admin/video-service',
      'PATCH',
      {
        provider: 'fal',
        password: 'local-testing-password-123',
        apiKey: 'other-test-key-not-real',
        enabled: false,
      },
      admin,
    );
    expect(r.status).toBe(409);
    expect(config.falKey).toBe('test-only-not-real');
    await settle(task.id, 'failed');
  });
  it('marks stale submission uncertain and keeps quota held until manual reconciliation', async () => {
    const t = await newTask(uid, 'generation', input, 'stale-key-0001');
    await (
      await db()
    ).query("UPDATE tasks SET status='submitting',lease_until=$2 WHERE id=$1", [
      t.id,
      new Date(Date.now() - 60000).toISOString(),
    ]);
    await recoverStale();
    const [row] = await (
      await db()
    ).query<{ status: string; quota_reserved: boolean }>('SELECT * FROM tasks WHERE id=$1', [t.id]);
    expect(row.status).toBe('uncertain');
    expect(row.quota_reserved).toBe(true);
    await settle(t.id, 'succeeded', assetId);
    const [u] = await (
      await db()
    ).query<{ quota: number; reserved: number }>('SELECT * FROM users WHERE id=$1', [uid]);
    expect(u.quota).toBe(0);
    expect(u.reserved).toBe(0);
  });
  it('revokes sessions when admin disables a member', async () => {
    expect((await request('admin/users/' + uid, 'PATCH', { disabled: true }, admin)).status).toBe(
      200,
    );
    expect((await request('auth/me', 'GET', undefined, member)).status).toBe(401);
  });
});

describe.sequential('Seedance configuration and accounting', () => {
  const secret = 'synthetic-zomio-api-fixture';
  const password = 'local-testing-password-123';
  beforeAll(async () => {
    await (await db()).query('DELETE FROM login_attempts');
    await (await db()).query('UPDATE users SET quota=5 WHERE id=$1', [aid]);
  });
  it('protects read-only model probing and never saves a candidate secret', async () => {
    expect((await request('admin/video-service/models', 'POST', {})).status).toBe(401);
    expect(
      (
        await request('admin/video-service/models', 'POST', {}, admin, {
          Origin: 'https://evil.test',
        })
      ).status,
    ).toBe(403);
    const f = vi.fn(async () => Response.json({ data: [{ id: 'seedance-fixture' }] }));
    vi.stubGlobal('fetch', f);
    const r = await request(
      'admin/video-service/models',
      'POST',
      { provider: 'seedance', password, apiKey: secret },
      admin,
    );
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      authenticated: true,
      verified: false,
      models: ['seedance-fixture'],
    });
    expect(config.seedanceKey).toBe('');
    expect(config.videoProvider).toBe('fal');
    expect(f).toHaveBeenCalledTimes(1);
    const bad = await request(
      'admin/video-service/models',
      'POST',
      { provider: 'seedance', password: 'wrong-password', apiKey: secret },
      admin,
    );
    expect(bad.status).toBe(403);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('fal: reads whole reference videos and joins them into one source clip', async () => {
    const clips: string[] = [];
    for (const [n, color] of ['red', 'blue'].entries()) {
      const file = path.join(config.dataDir, `clip-${n}.mp4`);
      await run(config.ffmpeg, [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=${color}:s=320x180:rate=25`,
        '-t',
        '3',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        file,
      ]);
      const form = new FormData();
      form.append(
        'file',
        new File([new Uint8Array(await readFile(file))], `clip-${n}.mp4`, { type: 'video/mp4' }),
      );
      const r = await request('assets', 'POST', form, admin);
      expect(r.status).toBe(201);
      clips.push((await r.json()).asset.id);
    }
    const back = await request(
      'admin/video-service',
      'PATCH',
      { provider: 'fal', password, apiKey: secret, enabled: true, confirmPaid: true },
      admin,
    );
    expect(back.status).toBe(200);
    expect(config.videoProvider).toBe('fal');
    videoIds = clips;
    const video = { ...input, mode: 'video', duration: 6 };
    // Ranges come from the prompt; a range past the end of the clip is refused up front.
    await expect(
      newTask(
        aid,
        'generation',
        { ...video, prompt: '视频1 第5到8秒，换成水彩风格', videoClips: [{ assetId: clips[0] }] },
        'clip-past-end',
      ),
    ).rejects.toThrow('超出了视频长度');
    // Client-supplied start/end are ignored: the server decides from the prompt.
    const t = await newTask(
      aid,
      'generation',
      {
        ...video,
        videoClips: [{ assetId: clips[0], start: 2, end: 2.5 }, { assetId: clips[1] }],
      },
      'clip-joined-ok',
    );
    expect((t.input as { videoClips: unknown }).videoClips).toEqual([
      { assetId: clips[0], start: 0, end: 3 },
      { assetId: clips[1], start: 0, end: 3 },
    ]);
    expect(t.input).toMatchObject({ assetId: clips[0], clipStart: 0 });
    // The worker trims each source, joins them into one reference.mp4 and uploads that.
    const mock = {
      upload: vi.fn(async (data: Buffer) => {
        expect(data.length).toBeGreaterThan(1000);
        return 'https://queue.fal.run/reference.mp4';
      }),
      submit: vi.fn(async () => {
        throw new SubmissionUncertain('test submission uncertain');
      }),
      status: vi.fn(async () => 'complete' as const),
      result: vi.fn(async () => ''),
      cancel: vi.fn(async () => true),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('Outbound network is prohibited in tests');
      }),
    );
    await processTask(t.id, mock);
    expect(mock.upload).toHaveBeenCalledTimes(1);
    // Submission is deliberately uncertain here; release it so later tests can rotate credentials.
    await settle(t.id, 'failed');
  });
  it('configures separate gateway credentials without readback and blocks video before reserving quota', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const r = await request(
      'admin/video-service',
      'PATCH',
      {
        provider: 'seedance',
        password,
        apiKey: secret,
        modelId: 'seedance-fixture',
        seedanceVersion: '2.0',
        enabled: true,
        confirmPaid: true,
      },
      admin,
    );
    expect(r.status).toBe(200);
    expect(await r.text()).not.toContain(secret);
    const info = await (await request('providers', 'GET', undefined, admin)).json();
    expect(info).toMatchObject({ provider: 'seedance', configured: true, verified: false });
    expect(info.capabilities.map((c: { input: string }) => c.input)).toEqual([
      'text',
      'image',
      'video',
    ]);
    expect(info.videoRelayReady).toBe(false);
    // Without a relay bucket there is no public URL for the clip: refuse before reserving.
    await expect(
      newTask(aid, 'generation', { ...input, mode: 'video', assetId }, 'seedance-block-video'),
    ).rejects.toThrow('中转存储');
    expect(
      (
        await (
          await db()
        ).query<{ reserved: number }>('SELECT reserved FROM users WHERE id=$1', [aid])
      )[0].reserved,
    ).toBe(0);
    expect(f).not.toHaveBeenCalled();
  });
  it('seedance: sends each reference video as its own public link and cleans the relay up', async () => {
    relay.ready = true;
    relay.uploads.length = 0;
    relay.deleted.length = 0;
    try {
      // Four videos is over the 3-video limit.
      await expect(
        newTask(
          aid,
          'generation',
          {
            ...input,
            mode: 'video',
            videoClips: [...videoIds, ...videoIds].map((id) => ({ assetId: id })),
          },
          'seedance-video-too-many',
        ),
      ).rejects.toThrow('最多 3 段');
      const t = await newTask(
        aid,
        'generation',
        {
          ...input,
          mode: 'video',
          aspectRatio: '16:9',
          prompt: '在视频1和视频2之间补一段过渡，视频2 最后2秒',
          videoClips: videoIds.map((id) => ({ assetId: id })),
        },
        'seedance-video-ok',
      );
      expect(t.input).toMatchObject({
        aspectRatio: 'adaptive',
        videoClips: [
          { assetId: videoIds[0], start: 0, end: 3 },
          { assetId: videoIds[1], start: 1, end: 3 },
        ],
      });
      const f = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ id: 'task-video' }))
        .mockResolvedValueOnce(Response.json({ id: 'task-video', status: 'failed' }));
      vi.stubGlobal('fetch', f);
      await processTask(t.id);
      const body = JSON.parse(f.mock.calls[0][1].body);
      expect(body.ratio).toBe('adaptive');
      expect(body.content).toEqual([
        { type: 'text', text: '在视频1和视频2之间补一段过渡，视频2' },
        {
          type: 'video_url',
          video_url: { url: 'https://relay.example/clip-1.mp4?X-Amz-Signature=x' },
          role: 'reference_video',
        },
        {
          type: 'video_url',
          video_url: { url: 'https://relay.example/clip-2.mp4?X-Amz-Signature=x' },
          role: 'reference_video',
        },
      ]);
      // 320×180 sources are scaled up past Seedance's ~409,600-pixel minimum.
      const first = await inspect(relay.uploads[0]);
      expect(first.width * first.height).toBeGreaterThanOrEqual(409600);
      expect(first.duration).toBeGreaterThan(2.5);
      const second = await inspect(relay.uploads[1]);
      expect(second.duration).toBeLessThan(2.5);
      expect(relay.deleted).toEqual(['k1', 'k2']);
    } finally {
      relay.ready = false;
    }
  });
  it('snapshots the selected model and settles supplier-confirmed failure after acceptance', async () => {
    const t = await newTask(
      aid,
      'generation',
      { ...input, provider: 'fal', modelId: 'client-injected-model' },
      'seedance-confirmed-failure',
    );
    expect(t.input).toMatchObject({
      provider: 'seedance',
      modelId: 'seedance-fixture',
      seedanceVersion: '2.0',
    });
    const changed = await request(
      'admin/video-service',
      'PATCH',
      { provider: 'fal', password, enabled: false },
      admin,
    );
    expect(changed.status).toBe(409);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ id: 'task-fixture' }))
        .mockResolvedValueOnce(
          Response.json({ id: 'task-fixture', status: 'failed', error: { message: secret } }),
        ),
    );
    await processTask(t.id);
    const [row] = await (
      await db()
    ).query<{ status: string; quota_reserved: boolean; error: string }>(
      'SELECT * FROM tasks WHERE id=$1',
      [t.id],
    );
    expect(row.status).toBe('failed');
    expect(row.quota_reserved).toBe(false);
    expect(row.error).not.toContain(secret);
    const [u] = await (
      await db()
    ).query<{ quota: number; reserved: number }>('SELECT quota,reserved FROM users WHERE id=$1', [
      aid,
    ]);
    expect(u).toMatchObject({ quota: 5, reserved: 0 });
    const state = await (await request('admin/video-service', 'GET', undefined, admin)).text();
    expect(state).not.toContain(secret);
    const audit = await (await db()).query('SELECT detail FROM audit');
    expect(JSON.stringify(audit)).not.toContain(secret);
  });
  it('refuses to save an API address as the model ID', async () => {
    const r = await request(
      'admin/video-service',
      'PATCH',
      { provider: 'seedance', password, modelId: 'https://zhili.zomio.cn/v1', enabled: false },
      admin,
    );
    expect(r.status).toBe(400);
    expect((await r.json()).error).toContain('不是 API 地址');
    expect(config.seedanceModel).toBe('seedance-fixture');
  });
  it('runs a full Seedance generation loop: submit, poll, download, decode, settle', async () => {
    const t = await newTask(
      aid,
      'generation',
      { ...input, duration: 6, resolution: '1080p', aspectRatio: '9:16' },
      'seedance-full-success',
    );
    expect(t.input).toMatchObject({ resolution: '1080p', aspectRatio: '9:16' });
    const video = 'https://ark-fixture.tos-cn-beijing.volces.com/out.mp4';
    const f = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: 'task-ok' }))
      .mockResolvedValueOnce(Response.json({ id: 'task-ok', status: 'running' }))
      .mockResolvedValueOnce(Response.json({ id: 'task-ok', status: 'succeeded' }))
      .mockResolvedValueOnce(
        Response.json({ id: 'task-ok', status: 'succeeded', content: { video_url: video } }),
      )
      .mockResolvedValueOnce(new Response(new Uint8Array(fixture)));
    vi.stubGlobal('fetch', f);
    await processTask(t.id);
    const body = JSON.parse(f.mock.calls[0][1].body);
    expect(body).toMatchObject({ resolution: '1080p', ratio: '9:16', duration: 6 });
    const [row] = await (
      await db()
    ).query<{ status: string; result_asset_id: string }>('SELECT * FROM tasks WHERE id=$1', [t.id]);
    expect(row.status).toBe('succeeded');
    expect(row.result_asset_id).toBeTruthy();
    const [u] = await (
      await db()
    ).query<{ quota: number; reserved: number }>('SELECT quota,reserved FROM users WHERE id=$1', [
      aid,
    ]);
    expect(u).toMatchObject({ quota: 4, reserved: 0 });
  });
  it('rejects durations and resolutions outside the model contract before reserving', async () => {
    await expect(
      newTask(aid, 'generation', { ...input, duration: 20 }, 'seedance-too-long'),
    ).rejects.toThrow('4–15');
    await expect(
      newTask(aid, 'generation', { ...input, resolution: '4k' }, 'seedance-4k-ok'),
    ).resolves.toBeTruthy();
  });
  it('sends several reference images in order and validates image modes before reserving', async () => {
    const ids: string[] = [];
    for (const [n, color] of ['red', 'green', 'blue'].entries()) {
      const file = path.join(config.dataDir, `ref-${n}.png`);
      await run(config.ffmpeg, [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=${color}:s=400x300`,
        '-frames:v',
        '1',
        file,
      ]);
      const form = new FormData();
      form.append(
        'file',
        new File([new Uint8Array(await readFile(file))], `ref-${n}.png`, { type: 'image/png' }),
      );
      const r = await request('assets', 'POST', form, admin);
      expect(r.status).toBe(201);
      ids.push((await r.json()).asset.id);
    }
    const image = { ...input, mode: 'image', aspectRatio: '9:16' };
    await expect(
      newTask(
        aid,
        'generation',
        { ...image, assetIds: ids.slice(0, 1), imageRole: 'first_last' },
        'multi-bad-pair',
      ),
    ).rejects.toThrow('2 张');
    await expect(
      newTask(
        aid,
        'generation',
        { ...image, assetIds: [ids[0], ids[0]], imageRole: 'reference' },
        'multi-dup',
      ),
    ).rejects.toThrow('重复');
    await expect(
      newTask(
        aid,
        'generation',
        { ...image, assetIds: [ids[0], assetId], imageRole: 'reference' },
        'multi-video',
      ),
    ).rejects.toThrow('不是图片');
    const t = await newTask(
      aid,
      'generation',
      { ...image, assetIds: ids, imageRole: 'reference' },
      'multi-reference-ok',
    );
    expect(t.input).toMatchObject({ assetIds: ids, assetId: ids[0], imageRole: 'reference' });
    const f = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: 'task-multi' }))
      .mockResolvedValueOnce(Response.json({ id: 'task-multi', status: 'failed' }));
    vi.stubGlobal('fetch', f);
    await processTask(t.id);
    const body = JSON.parse(f.mock.calls[0][1].body);
    expect(body.ratio).toBe('9:16');
    expect(body.content.map((c: { type: string; role?: string }) => c.role || c.type)).toEqual([
      'text',
      'reference_image',
      'reference_image',
      'reference_image',
    ]);
    expect(body.content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
    // Legacy single-asset image requests still become first-frame requests.
    const legacy = await newTask(
      aid,
      'generation',
      { ...image, aspectRatio: 'adaptive', assetId: ids[2] },
      'multi-legacy',
    );
    expect(legacy.input).toMatchObject({ assetIds: [ids[2]], imageRole: 'first_frame' });
    await cancelTask(aid, legacy.id);
    await processTask(legacy.id);
  });
  it('reconciles uncertain submissions against the gateway task list', async () => {
    const { reconcileUncertain } = await import('../src/server/tasks');
    const d = await db();
    const old = new Date(Date.now() - 5 * 60000);
    const mk = async (key: string) => {
      const t = await newTask(aid, 'generation', { ...input, duration: 6 }, key);
      await d.query("UPDATE tasks SET status='uncertain',error='x',updated_at=$2 WHERE id=$1", [
        t.id,
        old.toISOString(),
      ]);
      return t.id;
    };
    const adopted = await mk('reconcile-adopt-0001');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          items: [
            {
              id: 'cgt-adopted',
              model: 'seedance-fixture',
              duration: 6,
              resolution: '720p',
              created_at: Math.floor(old.getTime() / 1000) + 3,
            },
          ],
          total: 1,
        }),
      ),
    );
    await reconcileUncertain();
    const [a] = await d.query<{ status: string; provider_id: string }>(
      'SELECT * FROM tasks WHERE id=$1',
      [adopted],
    );
    expect(a.status).toBe('running');
    expect(JSON.parse(a.provider_id).requestId).toBe('cgt-adopted');
    await settle(adopted, 'failed');
    const lost = await mk('reconcile-lost-0001');
    const before = (
      await d.query<{ reserved: number }>('SELECT reserved FROM users WHERE id=$1', [aid])
    )[0].reserved;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ items: [], total: 0 })),
    );
    await reconcileUncertain();
    const [l] = await d.query<{ status: string; error: string; quota_reserved: boolean }>(
      'SELECT * FROM tasks WHERE id=$1',
      [lost],
    );
    expect(l.status).toBe('failed');
    expect(l.quota_reserved).toBe(false);
    expect(l.error).toContain('怎么改：');
    const after = (
      await d.query<{ reserved: number }>('SELECT reserved FROM users WHERE id=$1', [aid])
    )[0].reserved;
    expect(after).toBe(before - 1);
  });
  it('shrinks large reference images to a 2048 px JPEG before upload', async () => {
    const { referenceImage } = await import('../src/server/tasks');
    const { createAsset } = await import('../src/server/media');
    const file = path.join(config.dataDir, 'big-ref.png');
    await run(config.ffmpeg, [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=3000x2000',
      '-frames:v',
      '1',
      file,
    ]);
    const a = await createAsset(aid, 'big-ref.png', await readFile(file), 'upload');
    const out = await referenceImage(
      (a as unknown as { object_key: string }).object_key,
      a.mime,
      a.width,
      a.height,
    );
    expect(out.mime).toBe('image/jpeg');
    expect(out.data.length).toBeLessThan(a.bytes);
    const probeFile = path.join(config.dataDir, 'big-ref-out.jpg');
    await (await import('node:fs/promises')).writeFile(probeFile, out.data);
    const info = await inspect(out.data);
    expect(Math.max(info.width, info.height)).toBe(2048);
  });
  it('resumes a stranded accepted task by re-querying only, never resubmitting', async () => {
    const [pending] = await (
      await db()
    ).query<{ id: string }>("SELECT id FROM tasks WHERE idempotency_key='seedance-4k-ok'");
    await (
      await db()
    ).query("UPDATE tasks SET status='uncertain',provider_id=$2 WHERE id=$1", [
      pending.id,
      JSON.stringify({
        provider: 'seedance',
        requestId: 'task-r',
        statusUrl: '',
        resultUrl: '',
        cancelUrl: '',
      }),
    ]);
    const list = await (await request('tasks', 'GET', undefined, admin)).json();
    expect(list.tasks.find((x: { id: string }) => x.id === pending.id).resumable).toBe(true);
    const r = await request('tasks/' + pending.id + '/resume', 'POST', {}, admin);
    expect(r.status).toBe(200);
    const f = vi.fn().mockResolvedValueOnce(Response.json({ id: 'task-r', status: 'failed' }));
    vi.stubGlobal('fetch', f);
    await processTask(pending.id);
    expect(f.mock.calls.every(([, o]) => (o?.method || 'GET') === 'GET')).toBe(true);
    const [row] = await (
      await db()
    ).query<{ status: string }>('SELECT status FROM tasks WHERE id=$1', [pending.id]);
    expect(row.status).toBe('failed');
    config.seedanceKey = '';
    config.videoProvider = 'fal';
    config.paidEnabled = false;
  });
});
