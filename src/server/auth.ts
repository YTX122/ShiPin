import { randomBytes, createHash, scrypt as _scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { db, id, now } from './db';
import { config } from './config';
import { HttpError, need } from './errors';
import type { User } from '../shared/types';
const scrypt = promisify(_scrypt);
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export async function passwordHash(p: string) {
  const salt = randomBytes(16).toString('hex');
  const key = (await scrypt(p, salt, 64)) as Buffer;
  return salt + ':' + key.toString('hex');
}
export async function passwordMatches(p: string, h: string) {
  const [salt, key] = h.split(':');
  if (!salt || !key) return false;
  const actual = (await scrypt(p, salt, 64)) as Buffer;
  const expected = Buffer.from(key, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
export function safeUser(row: User): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    disabled: row.disabled,
    quota: Number(row.quota),
    reserved: Number(row.reserved),
    storage_limit: Number(row.storage_limit),
  };
}
export async function user(req: Request, admin = false): Promise<User> {
  const cookie = req.headers
    .get('cookie')
    ?.split(';')
    .map((x) => x.trim())
    .find((x) => x.startsWith('zomio_session='))
    ?.slice(14);
  need(cookie, 401, '请先登录');
  const [u] = await (
    await db()
  ).query<User>(
    'SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>$2',
    [hash(cookie), now()],
  );
  need(u && !u.disabled, 401, '登录已过期或账号已停用');
  if (admin) need(u.role === 'admin', 403, '需要管理员权限');
  return safeUser(u);
}
export async function session(userId: string) {
  const token = randomBytes(32).toString('hex');
  await (
    await db()
  ).query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)', [
    hash(token),
    userId,
    new Date(Date.now() + 7 * 86400000).toISOString(),
  ]);
  return `zomio_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800${config.mode === 'production' ? '; Secure' : ''}`;
}
export async function logout(req: Request) {
  const token = req.headers
    .get('cookie')
    ?.split(';')
    .map((x) => x.trim())
    .find((x) => x.startsWith('zomio_session='))
    ?.slice(14);
  if (token) await (await db()).query('DELETE FROM sessions WHERE token_hash=$1', [hash(token)]);
  return 'zomio_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0';
}
export function checkOrigin(req: Request) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  need(req.headers.get('x-zomio-request') === '1', 403, '请求验证失败');
  const origin = req.headers.get('origin');
  const base = new URL(config.appUrl);
  const allowed = [base.origin];
  if (config.mode === 'local')
    for (const host of ['localhost', '127.0.0.1']) {
      const u = new URL(base);
      u.hostname = host;
      allowed.push(u.origin);
    }
  need(!!origin && allowed.includes(origin), 403, '请求来源不允许');
}
export async function rateLimit(identity: string, limit = 10) {
  const d = await db();
  const key = hash(identity);
  await d.transaction(async (tx) => {
    await tx.query("SELECT key FROM settings WHERE key='generation_paused' FOR UPDATE");
    const [count] = await tx.query<{ n: string }>(
      'SELECT count(*) AS n FROM login_attempts WHERE identity=$1 AND created_at>$2',
      [key, new Date(Date.now() - 900000).toISOString()],
    );
    if (Number(count.n) >= limit) throw new HttpError(429, '尝试次数过多，请 15 分钟后重试');
    await tx.query('INSERT INTO login_attempts(id,identity,created_at) VALUES($1,$2,$3)', [
      id(),
      key,
      now(),
    ]);
  });
}
