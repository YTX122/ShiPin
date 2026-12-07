import { it, expect, vi, beforeEach } from 'vitest';
const fs = vi.hoisted(() => ({ statfs: vi.fn(), writeFile: vi.fn(), mkdir: vi.fn() }));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  ...fs,
}));
const { putObject } = await import('../src/server/storage');
const { config } = await import('../src/server/config');
beforeEach(() => {
  config.mode = 'local';
  vi.clearAllMocks();
  fs.mkdir.mockResolvedValue(undefined);
  fs.writeFile.mockResolvedValue(undefined);
});
it('refuses writes with 507 before touching media when reserve space is insufficient', async () => {
  fs.statfs.mockResolvedValue({ bavail: 10, bsize: 1024 });
  await expect(
    putObject('user/test.mp4', Buffer.from('fixture'), 'video/mp4'),
  ).rejects.toMatchObject({ status: 507 });
  expect(fs.writeFile).not.toHaveBeenCalled();
});
it('rejects path traversal before writing even when disk space is sufficient', async () => {
  fs.statfs.mockResolvedValue({ bavail: 1024 * 1024, bsize: 4096 });
  await expect(
    putObject('../escape.mp4', Buffer.from('fixture'), 'video/mp4'),
  ).rejects.toMatchObject({ status: 400 });
  expect(fs.writeFile).not.toHaveBeenCalled();
});
it('writes accepted private local objects with owner-only permissions', async () => {
  fs.statfs.mockResolvedValue({ bavail: 1024 * 1024, bsize: 4096 });
  await putObject('user/test.mp4', Buffer.from('fixture'), 'video/mp4');
  expect(fs.writeFile).toHaveBeenCalledWith(expect.any(String), expect.any(Buffer), {
    mode: 0o600,
  });
});
