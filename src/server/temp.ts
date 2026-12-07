import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config';
export async function tempDir(prefix: string) {
  const root = path.join(config.dataDir, 'tmp');
  await mkdir(root, { recursive: true });
  return mkdtemp(path.join(root, prefix));
}
export async function removeTemp(dir: string) {
  const root = path.resolve(config.dataDir, 'tmp');
  const absolute = path.resolve(dir);
  if (!absolute.startsWith(root + path.sep) || absolute === root)
    throw new Error('Refusing unsafe temporary directory removal');
  await rm(absolute, { recursive: true, force: true });
}
