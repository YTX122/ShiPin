import { test, expect } from '@playwright/test';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
test('本地完整工作流、刷新恢复、导出、浏览器播放及窄屏布局', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const screenshots = path.resolve('test-results/screenshots');
  await mkdir(screenshots, { recursive: true });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '创建你的创作空间' })).toBeVisible();
  await page.screenshot({ path: path.join(screenshots, '01-first-run.png'), fullPage: true });
  await page.getByRole('textbox', { name: '你的称呼' }).fill('本地验收管理员');
  await page.getByRole('textbox', { name: '邮箱', exact: true }).fill('browser@example.test');
  await page.getByLabel('密码', { exact: true }).fill('browser-test-password-2026');
  await page.getByRole('button', { name: '创建管理员', exact: true }).click();
  await expect(page.getByRole('heading', { name: /创作，从一个想法开始/ })).toBeVisible();
  await expect(page.getByRole('button', { name: '生成视频', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: /图生视频 让静态/ }).click();
  await expect(page.getByRole('button', { name: /上传图片/ })).toBeVisible();
  await page.getByRole('button', { name: /视频生视频 同一个动作/ }).click();
  await expect(page.getByRole('button', { name: /上传一段视频/ })).toBeVisible();
  await page.getByRole('button', { name: /文生视频 让文字/ }).click();
  await page.screenshot({
    path: path.join(screenshots, '02-generation-desktop.png'),
    fullPage: true,
  });
  // Configuration uses a synthetic key, never contacts fal and stays disabled.
  const fixtureSecret = 'browser-fixture-fal-secret-not-real';
  await page.getByRole('button', { name: '配置视频服务', exact: true }).click();
  const configDialog = page.getByRole('dialog', { name: '配置视频服务', exact: true });
  await expect(configDialog).toBeVisible();
  await page.getByLabel('fal.ai API Key', { exact: true }).fill(fixtureSecret);
  await page.getByLabel('当前管理员密码', { exact: true }).fill('browser-test-password-2026');
  await page.getByRole('button', { name: '保存配置（不生成）', exact: true }).click();
  await expect(configDialog.getByRole('status')).toContainText('配置已保存');
  await expect(page.getByLabel('fal.ai API Key', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('当前管理员密码', { exact: true })).toHaveValue('');
  const publicProviderState = await (await page.request.get('/api/providers')).text();
  expect(publicProviderState).not.toContain(fixtureSecret);
  expect(JSON.parse(publicProviderState)).toMatchObject({ configured: true, enabled: false });
  expect(
    await page.evaluate(
      (secret) => JSON.stringify({ ...localStorage, ...sessionStorage }).includes(secret),
      fixtureSecret,
    ),
  ).toBe(false);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
    .toBe(true);
  await page.screenshot({
    path: path.join(screenshots, '05-video-service-mobile.png'),
    fullPage: true,
  });
  await page.getByRole('button', { name: '关闭视频服务配置', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: '配置视频服务', exact: true }).click();
  await expect(configDialog).toContainText('已配置（不回显）');
  await expect(page.getByLabel('fal.ai API Key', { exact: true })).toHaveValue('');
  await page.getByLabel('当前管理员密码', { exact: true }).fill('browser-test-password-2026');
  await page.getByRole('button', { name: '清除密钥并关闭生成', exact: true }).click();
  await expect(configDialog.getByRole('status')).toContainText('已清除');
  await page.getByRole('button', { name: '关闭视频服务配置', exact: true }).click();
  await page.getByRole('button', { name: '配置视频服务', exact: true }).click();
  await page.getByLabel('视频服务', { exact: true }).selectOption('seedance');
  await page.getByLabel('Zomio 网关 API Key', { exact: true }).fill('browser-gateway-fixture-only');
  await page.getByLabel('当前管理员密码', { exact: true }).fill('browser-test-password-2026');
  // Browser fixture exercises UI; server model probing is separately tested with mocked fetch.
  await page.route('**/api/admin/video-service/models', async (route) => {
    expect(route.request().method()).toBe('POST');
    await route.fulfill({
      json: {
        models: ['seedance-fixture'],
        authenticated: true,
        verified: false,
        message: '模型列表认证通过，未生成视频。',
      },
    });
  });
  await page.getByRole('button', { name: '验证密钥并读取模型（不生成）', exact: true }).click();
  await expect(page.getByLabel('设 seedance-fixture 为默认', { exact: true })).toBeChecked();
  await expect(page.getByLabel('在创作页提供 seedance-fixture', { exact: true })).toBeChecked();
  await page.getByRole('button', { name: '保存配置（不生成）', exact: true }).click();
  await expect(configDialog.getByRole('status')).toContainText('配置已保存');
  await expect(page.getByLabel('Zomio 网关 API Key', { exact: true })).toHaveValue('');
  expect(
    await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage })),
  ).not.toContain('browser-gateway-fixture-only');
  await page.screenshot({ path: path.join(screenshots, '06-seedance-mobile.png'), fullPage: true });
  await page.getByRole('button', { name: '关闭视频服务配置', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: /视频生视频/ }).click();
  await expect(page.getByText(/本机火山通道暂不支持参考视频/)).toBeVisible();
  await expect(page.getByRole('button', { name: '生成视频', exact: true })).toBeDisabled();
  await page.setViewportSize({ width: 1536, height: 1000 });
  const headers = { Origin: 'http://localhost:3100', 'x-zomio-request': '1' };
  const upload = await page.request.post('/api/assets', {
    headers,
    multipart: {
      file: {
        name: '本地测试色条（非 AI）.mp4',
        mimeType: 'video/mp4',
        buffer: await readFile('test-results/media/local-test-pattern.mp4'),
      },
    },
  });
  expect(upload.status()).toBe(201);
  await page.getByRole('button', { name: /新建作品/ }).click();
  await expect(page.getByLabel('作品名称')).toBeVisible();
  await expect(page.locator('.editor-asset').first()).toBeVisible({ timeout: 12000 });
  await page.locator('.editor-asset').first().click();
  await expect(page.getByTestId('timeline-clip')).toHaveCount(1);
  await page.getByLabel('片段时长', { exact: true }).fill('1.6');
  await page.getByLabel('作品名称').fill('本地多轨验收作品');
  await page.getByLabel('导出分辨率').selectOption('720p');
  await page.getByRole('button', { name: '添加字幕', exact: true }).click();
  await page.getByLabel('字幕内容', { exact: true }).fill('你好，Zomio · 本地素材验收');
  await page.getByLabel('片段时长', { exact: true }).fill('1.6');
  await expect(page.getByTestId('timeline-clip')).toHaveCount(2);
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await page.getByRole('button', { name: '重做', exact: true }).click();
  await expect(page.locator('.save-state')).toHaveText('已保存', { timeout: 10000 });
  await page.getByRole('button', { name: '保存版本', exact: true }).click();
  for (const [ratio, expected] of [
    ['9:16', 9 / 16],
    ['1:1', 1],
    ['16:9', 16 / 9],
  ] as const) {
    await page.getByLabel('导出画面比例').selectOption(ratio);
    await expect
      .poll(async () => {
        const box = await page.locator('.editor-preview-frame').boundingBox();
        return Math.abs(box!.width / box!.height - expected);
      })
      .toBeLessThan(0.01);
  }
  await expect(page.locator('.save-state')).toHaveText('已保存');
  await page.screenshot({ path: path.join(screenshots, '03-editor-desktop.png'), fullPage: true });
  await page.reload();
  await page.getByRole('button', { name: '视频编辑', exact: true }).click();
  await expect(page.getByLabel('作品名称')).toHaveValue('本地多轨验收作品');
  await expect(page.getByTestId('timeline-clip')).toHaveCount(2);
  await page.getByRole('button', { name: '导出 MP4', exact: true }).click();
  await page.getByRole('button', { name: '我的作品', exact: true }).click();
  await expect(page.locator('.work-card')).toHaveCount(1, { timeout: 45000 });
  const video = page.locator('.work-card video');
  await expect
    .poll(() =>
      video.evaluate((v) => ({
        ready: (v as HTMLVideoElement).readyState,
        duration: (v as HTMLVideoElement).duration,
      })),
    )
    .toMatchObject({ duration: 1.6 });
  await video.evaluate(async (v) => {
    const el = v as HTMLVideoElement;
    el.muted = true;
    await el.play();
  });
  await expect
    .poll(() => video.evaluate((v) => (v as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0);
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: /下载 MP4/ }).click();
  const file = await download;
  expect(file.suggestedFilename()).toContain('.mp4');
  await file.saveAs('test-results/browser-export.mp4');
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  await expect(page.getByRole('heading', { name: /让创作空间/ }).first()).toBeVisible();
  await page.screenshot({ path: path.join(screenshots, '04-admin-desktop.png'), fullPage: true });
  for (const tab of ['AI 创作', '视频编辑', '素材库', '我的作品', '管理后台']) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: tab, exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      )
      .toBe(true);
    await page.screenshot({
      path: path.join(screenshots, 'mobile-' + tab + '.png'),
      fullPage: true,
    });
  }
  // A video used as an audio source must not cover the visual preview.
  const allProjects = await (await page.request.get('/api/projects')).json();
  const projectRecord = allProjects.projects[0];
  const visual = projectRecord.timeline.clips.find((clip: { assetId?: string }) => clip.assetId);
  projectRecord.timeline.clips.push({
    ...visual,
    id: crypto.randomUUID(),
    trackId: 'audio-1',
    volume: 0.1,
  });
  const update = await page.request.put('/api/projects/' + projectRecord.id, {
    headers,
    data: { timeline: projectRecord.timeline, revision: projectRecord.revision },
  });
  expect(update.status()).toBe(200);
  await page.reload();
  await page.getByRole('button', { name: '视频编辑', exact: true }).click();
  await expect(page.locator('.editor-preview-frame video')).toHaveCount(1);
  await expect(page.locator('.editor-preview-frame audio')).toHaveCount(1);
  // No supplier credential exists. This exercises a real local 503, never paid generation.
  await page.setViewportSize({ width: 1536, height: 1000 });
  const identity = await (await page.request.get('/api/auth/me')).json();
  const pendingKey = 'browser-recovery-same-original-key';
  const pendingBody = JSON.stringify({
    kind: 'generation',
    input: {
      mode: 'text',
      prompt: '恢复验收，不应发送到任何供应商',
      duration: 6,
      aspectRatio: '16:9',
      clipStart: 0,
      preprocessor: 'depth',
      strength: 0.8,
      consent: true,
    },
  });
  const slot = 'zomio-pending-generation:' + identity.user.id;
  await page.evaluate(
    ({ slot, pendingKey, pendingBody }) =>
      localStorage.setItem(slot, JSON.stringify({ key: pendingKey, body: pendingBody })),
    { slot, pendingKey, pendingBody },
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.reload();
    const retry = page.getByRole('button', { name: '用原始编号核对提交（不会重复创建任务）' });
    await expect(retry).toBeVisible();
    const response = page.waitForResponse(
      (r) => r.url().endsWith('/api/tasks') && r.request().method() === 'POST',
    );
    await retry.click();
    const refused = await response;
    expect(refused.status()).toBe(503);
    expect(refused.request().headers()['idempotency-key']).toBe(pendingKey);
    expect(refused.request().postData()).toBe(pendingBody);
    await expect(retry).toBeEnabled();
    expect(await page.evaluate((slot) => JSON.parse(localStorage.getItem(slot)!).key, slot)).toBe(
      pendingKey,
    );
  }
  await page.evaluate((slot) => localStorage.removeItem(slot), slot);
  expect(errors).toEqual([]);
});
