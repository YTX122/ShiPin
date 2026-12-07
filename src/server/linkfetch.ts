// Reads a video from wherever the user points: a local path, a direct media URL, or any page
// (抖音 / 小红书 / 快手 / B 站 / TikTok / YouTube / any site with a <video>). Tried in order:
//   1. local file (local mode only)        2. direct media URL
//   3. page HTML embedded state             4. yt-dlp (if installed), with the Zomio browser cookies
//   5. a real browser (Edge/Chrome) with a persistent, logged-in Zomio profile: read the page's
//      own API responses / state, or capture the video stream it plays
//   6. record the playing <video> in that browser (works even when no file is ever served)
// Results are cached per user and normalized link for a day.
import path from 'node:path';
import os from 'node:os';
import dns from 'node:dns/promises';
import net from 'node:net';
import { createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileTypeFromFile } from 'file-type';
import { config } from './config';
import { db, id, now } from './db';
import { HttpError, need } from './errors';
import { createAssetFromFile, ownedAsset, run, type AssetRow } from './media';
import { tempDir, removeTemp } from './temp';
import {
  platformOf,
  normalizeLink,
  isLocalPath,
  PLATFORM_NAMES,
  type LinkInfo,
  type LinkPlatform,
} from '../shared/links';
import {
  extractFromJson,
  embeddedStates,
  htmlMeta,
  ytdlpMeta,
  pickMediaResponse,
  cookiesTxt,
  douyinCanonical,
  douyinId,
  type Extracted,
} from './link-parse';

export interface LinkResult {
  info: LinkInfo;
  video: AssetRow | null;
  images: AssetRow[];
}
type Say = (text: string) => void;

const MAX_BYTES = 1024 * 1024 * 1024;
const RECORD_SECONDS = 120;
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const REFERER: Partial<Record<LinkPlatform, string>> = {
  douyin: 'https://www.douyin.com/',
  xiaohongshu: 'https://www.xiaohongshu.com/',
  bilibili: 'https://www.bilibili.com/',
  kuaishou: 'https://www.kuaishou.com/',
  weibo: 'https://weibo.com/',
};
export const LOGIN_PAGES: Partial<Record<LinkPlatform, string>> = {
  douyin: 'https://www.douyin.com/',
  xiaohongshu: 'https://www.xiaohongshu.com/explore',
  kuaishou: 'https://www.kuaishou.com/',
  bilibili: 'https://passport.bilibili.com/login',
  tiktok: 'https://www.tiktok.com/login',
  youtube: 'https://accounts.google.com/',
  weibo: 'https://weibo.com/login.php',
};
// Session cookies that mean "logged in" on each platform.
const LOGIN_COOKIES: Partial<Record<LinkPlatform, [RegExp, string]>> = {
  douyin: [/douyin\.com$/, 'sessionid'],
  xiaohongshu: [/xiaohongshu\.com$/, 'web_session'],
  kuaishou: [/kuaishou\.com$/, 'userId'],
  bilibili: [/bilibili\.com$/, 'SESSDATA'],
  tiktok: [/tiktok\.com$/, 'sessionid'],
  weibo: [/weibo\.com$/, 'SUB'],
};

const browserDir = () => path.join(config.dataDir, 'browser');
const profileDir = () => path.join(browserDir(), 'profile');
const cookieFile = () => path.join(browserDir(), 'cookies.txt');

// ---------- safety ----------
function privateIp(ip: string) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateIp(v.slice(7));
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff');
}
/** Only public http(s) hosts. Stops links from reaching this machine or the LAN. */
export async function assertPublicUrl(raw: string) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new HttpError(400, '链接格式不正确');
  }
  need(u.protocol === 'https:' || u.protocol === 'http:', 400, '只支持 http / https 链接');
  need(!u.username && !u.password, 400, '链接里不能带账号密码');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((x) => x.address);
  need(ips.length, 400, `打不开「${host}」：域名解析失败，检查链接或网络`);
  need(!ips.some(privateIp), 400, '不能读取内网或本机地址');
  return u;
}

// ---------- tool discovery ----------
type Tool = { cmd: string; pre: string[]; version: string } | null;
const g = globalThis as typeof globalThis & {
  zomioYtdlp?: Promise<Tool>;
  zomioBrowserLock?: Promise<void>;
  zomioBrowser?: { ctx: import('playwright-core').BrowserContext; headless: boolean; timer?: NodeJS.Timeout };
};
async function tryTool(cmd: string, pre: string[]): Promise<Tool> {
  try {
    const v = (await run(cmd, [...pre, '--version'], AbortSignal.timeout(20000))).trim();
    return /^\d{4}\.\d{2}\.\d{2}/.test(v) ? { cmd, pre, version: v.split('\n')[0] } : null;
  } catch {
    return null;
  }
}
export function ytdlp(): Promise<Tool> {
  return (g.zomioYtdlp ??= (async () => {
    if (process.env.YTDLP_PATH) return tryTool(process.env.YTDLP_PATH, []);
    for (const [cmd, pre] of [
      ['yt-dlp', []],
      ['python', ['-m', 'yt_dlp']],
      ['py', ['-m', 'yt_dlp']],
      ['python3', ['-m', 'yt_dlp']],
    ] as [string, string[]][]) {
      const t = await tryTool(cmd, pre);
      if (t) return t;
    }
    return null;
  })());
}
export function resetToolCache() {
  g.zomioYtdlp = undefined;
}
export function browserPath(): string | null {
  const env = process.env.LINK_BROWSER_PATH || process.env.BROWSER_PATH;
  if (env) return existsSync(env) ? env : null;
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates =
    process.platform === 'win32'
      ? [
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
          path.join(local, 'Google/Chrome/Application/chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/microsoft-edge', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find((p) => existsSync(p)) ?? null;
}

// ---------- shared browser (one persistent profile, one user at a time) ----------
async function withBrowserLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = g.zomioBrowserLock ?? Promise.resolve();
  let release!: () => void;
  g.zomioBrowserLock = new Promise<void>((r) => (release = r));
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}
async function closeBrowser() {
  const b = g.zomioBrowser;
  g.zomioBrowser = undefined;
  if (b?.timer) clearTimeout(b.timer);
  await b?.ctx.close().catch(() => {});
}
async function browser(headless: boolean) {
  if (g.zomioBrowser && g.zomioBrowser.headless === headless) {
    clearTimeout(g.zomioBrowser.timer);
    return g.zomioBrowser.ctx;
  }
  await closeBrowser();
  const exe = browserPath();
  need(
    exe,
    503,
    '这台电脑上没找到 Edge 或 Chrome，没法用浏览器读取链接。\n怎么改：装一个 Edge / Chrome，或在 .env.local 里设 LINK_BROWSER_PATH=浏览器 exe 的完整路径。',
  );
  const { chromium } = await import('playwright-core');
  await mkdir(profileDir(), { recursive: true });
  const ctx = await chromium.launchPersistentContext(profileDir(), {
    executablePath: exe,
    headless,
    viewport: headless ? { width: 1280, height: 860 } : null,
    // Headless builds announce "HeadlessChrome"; 小红书 answers that with an empty page.
    ...(headless ? { userAgent: DESKTOP_UA } : {}),
    locale: 'zh-CN',
    acceptDownloads: false,
    ignoreDefaultArgs: ['--enable-automation', '--mute-audio'],
    args: [
      '--disable-blink-features=AutomationControlled',
      '--autoplay-policy=no-user-gesture-required',
      '--no-first-run',
      '--no-default-browser-check',
      ...(headless ? [] : ['--window-size=1280,900']),
    ],
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  g.zomioBrowser = { ctx, headless };
  ctx.on('close', () => {
    if (g.zomioBrowser?.ctx === ctx) g.zomioBrowser = undefined;
  });
  return ctx;
}
function idleClose() {
  const b = g.zomioBrowser;
  if (!b) return;
  clearTimeout(b.timer);
  b.timer = setTimeout(() => void withBrowserLock(closeBrowser), 120_000);
  b.timer.unref?.();
}

/** Exports the profile's cookies for yt-dlp. Called after login and after each browser read. */
async function exportCookies(ctx: import('playwright-core').BrowserContext) {
  try {
    const cookies = await ctx.cookies();
    await mkdir(browserDir(), { recursive: true });
    await writeFile(cookieFile(), cookiesTxt(cookies), { mode: 0o600 });
  } catch {}
}

/** Which platforms the Zomio browser profile is logged in to (read from the exported cookies). */
export async function loginState(): Promise<Partial<Record<LinkPlatform, boolean>>> {
  let txt = '';
  try {
    txt = await readFile(cookieFile(), 'utf8');
  } catch {}
  const out: Partial<Record<LinkPlatform, boolean>> = {};
  const nowSec = Date.now() / 1000;
  for (const [p, [domain, name]] of Object.entries(LOGIN_COOKIES) as [LinkPlatform, [RegExp, string]][])
    out[p] = txt.split('\n').some((line) => {
      const f = line.replace(/^#HttpOnly_/, '').split('\t');
      return (
        f.length >= 7 && domain.test(f[0]) && f[5] === name && !!f[6] &&
        (Number(f[4]) === 0 || Number(f[4]) > nowSec) &&
        // 小红书 hands guests a web_session too; guest ones start with 0300.
        !(p === 'xiaohongshu' && f[6].startsWith('0300'))
      );
    });
  return out;
}

const g3 = globalThis as typeof globalThis & { zomioLoginOpen?: LinkPlatform | null };
export const loginWindowOpen = () => g3.zomioLoginOpen ?? null;

/**
 * Opens a visible browser window on the platform's login page and returns at once; the window
 * stays until the user closes it (or 10 minutes). Local mode only: it opens on this computer.
 */
export function openLoginWindow(platform: LinkPlatform) {
  need(config.mode === 'local', 400, '只有本机模式能弹出登录窗口；服务器部署请用 YTDLP_COOKIES 配 cookies.txt');
  const page = LOGIN_PAGES[platform];
  need(page, 400, '这个平台不需要登录');
  need(!g3.zomioLoginOpen, 409, '登录窗口已经开着了，登录完关掉它就行');
  need(browserPath(), 503, '这台电脑上没找到 Edge 或 Chrome。装一个，或在 .env.local 里设 LINK_BROWSER_PATH');
  g3.zomioLoginOpen = platform;
  void withBrowserLock(async () => {
    const ctx = await browser(false);
    const p = ctx.pages()[0] ?? (await ctx.newPage());
    await p.goto(page, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await p.bringToFront().catch(() => {});
    // Keep cookies fresh while the user logs in, so closing the window abruptly loses nothing.
    const tick = setInterval(() => void exportCookies(ctx), 5000);
    try {
      await Promise.race([
        new Promise<void>((r) => ctx.once('close', () => r())),
        new Promise<void>((r) => {
          const check = () => (ctx.pages().length === 0 ? r() : undefined);
          ctx.on('page', (pg) => pg.once('close', check));
          for (const pg of ctx.pages()) pg.once('close', check);
        }),
        new Promise<void>((r) => setTimeout(r, 600_000)),
      ]);
    } finally {
      clearInterval(tick);
      await exportCookies(ctx);
      await closeBrowser();
    }
  })
    .catch((e) => console.warn('login window failed', String(e).slice(0, 200)))
    .finally(() => {
      g3.zomioLoginOpen = null;
    });
}

// ---------- downloads ----------
async function fetchHops(raw: string, init: RequestInit, signal: AbortSignal) {
  let url = raw;
  for (let hop = 0; hop < 6; hop++) {
    await assertPublicUrl(url);
    const r = await fetch(url, { ...init, redirect: 'manual', signal });
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) {
      await r.body?.cancel().catch(() => {});
      url = new URL(loc, url).toString();
      continue;
    }
    return { r, url };
  }
  throw new HttpError(502, '链接跳转次数太多');
}
const headersFor = (platform: LinkPlatform, ua = DESKTOP_UA, cookie?: string) => ({
  'User-Agent': ua,
  Accept: '*/*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  ...(REFERER[platform] ? { Referer: REFERER[platform]! } : {}),
  ...(cookie ? { Cookie: cookie } : {}),
});

/** Follows short links (v.douyin.com/xhslink.com/b23.tv) to the real page. */
async function resolveShort(url: string, signal: AbortSignal) {
  if (!/^(v\.douyin\.com|xhslink\.com|b23\.tv|v\.kuaishou\.com|vm\.tiktok\.com|vt\.tiktok\.com|youtu\.be|t\.cn)$/i.test(new URL(url).hostname))
    return url;
  try {
    const { r, url: final } = await fetchHops(url, { method: 'GET', headers: headersFor(platformOf(url), MOBILE_UA) }, signal);
    await r.body?.cancel().catch(() => {});
    return final;
  } catch {
    return url;
  }
}

async function streamToFile(r: Response, file: string, say: Say, label: string) {
  need(r.ok || r.status === 206, 502, `下载失败（HTTP ${r.status}）`);
  need(r.body, 502, '下载内容为空');
  const total = Number(r.headers.get('content-length') || 0);
  need(!total || total <= MAX_BYTES, 413, '视频超过 1 GB，太大了');
  const out = createWriteStream(file, { mode: 0o600 });
  const reader = r.body.getReader();
  let n = 0;
  let last = 0;
  try {
    for (;;) {
      const x = await reader.read();
      if (x.done) break;
      n += x.value.length;
      need(n <= MAX_BYTES, 413, '视频超过 1 GB，太大了');
      if (!out.write(x.value)) await once(out, 'drain');
      if (Date.now() - last > 1000) {
        last = Date.now();
        say(`${label}：已下载 ${(n / 1048576).toFixed(1)} MB${total ? ' / ' + (total / 1048576).toFixed(1) + ' MB' : ''}`);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    out.end();
    await once(out, 'close');
  }
  need(n > 1024, 502, '下载到的文件是空的');
}

async function download(url: string, file: string, platform: LinkPlatform, say: Say, signal: AbortSignal, cookie?: string) {
  if (/\.m3u8(\?|$)/i.test(url)) return hls(url, file, platform, signal, cookie);
  const { r } = await fetchHops(url, { headers: headersFor(platform, DESKTOP_UA, cookie) }, AbortSignal.any([signal, AbortSignal.timeout(600_000)]));
  const type = r.headers.get('content-type') || '';
  if (/mpegurl/i.test(type)) {
    await r.body?.cancel().catch(() => {});
    return hls(url, file, platform, signal, cookie);
  }
  need(!/text\/html/i.test(type), 415, '这个地址是网页，不是视频文件');
  await streamToFile(r, file, say, '正在下载视频');
}
async function hls(url: string, file: string, platform: LinkPlatform, signal: AbortSignal, cookie?: string) {
  await assertPublicUrl(url);
  const h = headersFor(platform, DESKTOP_UA, cookie);
  await run(
    config.ffmpeg,
    [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-protocol_whitelist', 'http,https,tcp,tls,crypto',
      '-user_agent', h['User-Agent'],
      '-headers', Object.entries(h).filter(([k]) => k !== 'User-Agent').map(([k, v]) => `${k}: ${v}\r\n`).join(''),
      '-t', '1800', '-i', url, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', file,
    ],
    signal,
  );
}

const VIDEO_OK = ['video/mp4', 'video/webm', 'video/quicktime'];
/** Anything ffmpeg can read becomes an H.264/AAC MP4 (mkv/flv/avi/HEVC-only/webm recordings). */
export async function playableVideo(file: string, signal?: AbortSignal, force = false): Promise<string> {
  const t = await fileTypeFromFile(file);
  let hevc = false;
  if (!force && t && VIDEO_OK.includes(t.mime)) {
    try {
      const codec = (await run(config.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], signal)).trim();
      hevc = /hevc|h265|av1/i.test(codec);
    } catch {}
    if (!hevc) return file;
  }
  const out = file.replace(/\.[^./\\]+$/, '') + '-h264.mp4';
  await run(
    config.ffmpeg,
    [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', file,
      '-map', '0:v:0', '-map', '0:a:0?', '-t', '1800',
      '-vf', "scale='min(1920,iw)':'-2':flags=bicubic,fps=fps='min(60,source_fps)'",
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out,
    ],
    signal,
  ).catch(async (e) => {
    // Older ffmpeg without source_fps: retry without the fps cap.
    if (!/source_fps|Undefined constant/i.test(String(e))) throw e;
    await run(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-map', '0:v:0', '-map', '0:a:0?', '-t', '1800', '-vf', "scale='min(1920,iw)':'-2'", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', out], signal);
  });
  return out;
}

// ---------- tiers ----------
async function fromHtml(url: string, platform: LinkPlatform, signal: AbortSignal): Promise<Extracted | null> {
  try {
    const ua = platform === 'douyin' ? MOBILE_UA : DESKTOP_UA;
    const { r, url: final } = await fetchHops(url, { headers: { ...headersFor(platform, ua), Accept: 'text/html,*/*' } }, AbortSignal.any([signal, AbortSignal.timeout(20000)]));
    if (!/text\/html/i.test(r.headers.get('content-type') || '')) {
      await r.body?.cancel().catch(() => {});
      return null;
    }
    const html = (await r.text()).slice(0, 6_000_000);
    const base = htmlMeta(html, final);
    const want = platform === 'douyin' ? douyinId(url) : undefined;
    for (const s of embeddedStates(html)) {
      const x = extractFromJson(platform, s, want);
      if (x && (x.videos.length || x.images.length)) return { ...x, meta: { ...base.meta, ...x.meta } };
    }
    return base;
  } catch (e) {
    if (signal.aborted) throw e;
    return null;
  }
}

async function fromYtdlp(url: string, dir: string, say: Say, signal: AbortSignal): Promise<{ file: string; meta: Partial<LinkInfo>; subs?: string } | null> {
  const tool = await ytdlp();
  if (!tool) return null;
  say('正在用 yt-dlp 读取…');
  const cookies = process.env.YTDLP_COOKIES || (existsSync(cookieFile()) ? cookieFile() : '');
  const ffdir = path.isAbsolute(config.ffmpeg) ? ['--ffmpeg-location', path.dirname(config.ffmpeg)] : [];
  try {
    await run(
      tool.cmd,
      [
        ...tool.pre,
        '--no-playlist', '--no-warnings', '--no-progress', '--restrict-filenames',
        '--max-filesize', '1G', '--socket-timeout', '30', '--retries', '2',
        '-f', 'bv*[height<=1080][vcodec^=avc]+ba/b[height<=1080][vcodec^=avc]/bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b',
        '--merge-output-format', 'mp4',
        '--write-info-json', '--write-subs', '--write-auto-subs', '--sub-langs', 'zh.*,cmn.*,en.*,ai-zh',
        '--convert-subs', 'srt',
        ...(cookies ? ['--cookies', cookies] : []),
        ...ffdir,
        '-o', path.join(dir, 'yt.%(ext)s'),
        url,
      ],
      AbortSignal.any([signal, AbortSignal.timeout(600_000)]),
    );
  } catch (e) {
    if (signal.aborted) throw e;
    const msg = String((e as Error).message || '');
    console.warn('yt-dlp failed', msg.slice(-200));
    return null;
  }
  const files = await readdir(dir);
  const media = files.find((f) => /^yt\.(mp4|webm|mkv|mov|flv)$/.test(f));
  if (!media) return null;
  let meta: Partial<LinkInfo> = {};
  const infoName = files.find((f) => f.endsWith('.info.json'));
  if (infoName)
    try {
      meta = ytdlpMeta(JSON.parse(await readFile(path.join(dir, infoName), 'utf8')));
    } catch {}
  const sub = files.find((f) => f.endsWith('.srt'));
  return { file: path.join(dir, media), meta, subs: sub ? await readFile(path.join(dir, sub), 'utf8') : undefined };
}

// Real challenges only. Login pop-ups (手机号 + 验证码) are not a block: the data is usually there.
const looksBlocked = (text: string) =>
  /安全验证|请完成.{0,8}验证|(滑动|拖动|按住).{0,12}(拼图|滑块|完成验证)|captcha|verify you are human|访问过于频繁|操作太频繁/i.test(text);

interface BrowserRead {
  found: Extracted;
  mediaUrl?: string;
  cookie: string;
  recorded?: string;
  duration?: number;
}
/** Opens the page in the Zomio browser, listens to what it loads, and records as last resort. */
async function fromBrowser(url: string, platform: LinkPlatform, dir: string, say: Say, signal: AbortSignal, headless: boolean): Promise<BrowserRead | 'blocked' | null> {
  const ctx = await browser(headless);
  const page = await ctx.newPage();
  const seen: { url: string; type: string; length: number }[] = [];
  const found: Extracted = { meta: {}, videos: [], images: [] };
  const want = platform === 'douyin' ? douyinId(url) : undefined;
  const merge = (x: Extracted | null) => {
    if (!x) return;
    found.meta = { ...x.meta, ...found.meta };
    found.videos.push(...x.videos.filter((v) => !found.videos.includes(v)));
    if (!found.images.length) found.images = x.images;
  };
  page.on('response', async (r) => {
    try {
      const u = r.url();
      const h = r.headers();
      const type = h['content-type'] || '';
      const range = h['content-range']?.match(/\/(\d+)$/)?.[1];
      seen.push({ url: u, type, length: Number(range || h['content-length'] || 0) });
      // The page's own data APIs carry the clean video URLs and the numbers.
      if (/json/i.test(type) && /aweme\/(v1|v2)\/web\/(aweme\/detail|feed|related)|\/api\/sns\/web\/v1\/(feed|note)|graphql|\/rest\/v\/photo|\/x\/web-interface\/view/i.test(u)) {
        const body = await r.text();
        if (body.length < 8_000_000) merge(extractFromJson(platform, JSON.parse(body), want));
      }
    } catch {}
  });
  const abort = () => void page.close().catch(() => {});
  signal.addEventListener('abort', abort, { once: true });
  try {
    say(headless ? `正在用浏览器打开${PLATFORM_NAMES[platform]}页面…` : `${PLATFORM_NAMES[platform]}要求登录或验证：请在弹出的浏览器窗口里扫码登录 / 拖动拼图，完成后会自动继续（最多等 3 分钟）…`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    if (!headless) await page.bringToFront().catch(() => {});
    // Wait for data or a playing video; the verify window gets longer.
    const deadline = Date.now() + (headless ? 15000 : 180000);
    let blocked = false;
    let tick = 0;
    while (Date.now() < deadline && !signal.aborted) {
      await page.waitForTimeout(1000);
      if (found.videos.length || found.images.length) break;
      // SSR state (小红书 __INITIAL_STATE__, 抖音 RENDER_DATA) is often ready before any API call.
      if (tick++ % 2 === 0) {
        const html = await page.content().catch(() => '');
        for (const s of embeddedStates(html)) merge(extractFromJson(platform, s, want));
        if (found.videos.length || found.images.length) break;
      }
      const state = await page
        .evaluate(() => ({
          text: document.body?.innerText?.slice(0, 3000) || '',
          playing: [...document.querySelectorAll('video')].some((v) => v.readyState >= 2 && v.duration > 0.5),
        }))
        .catch(() => ({ text: '', playing: false }));
      // Challenges usually live in an iframe (抖音 rmc.bytedance.com/verifycenter).
      const frameHit = page
        .frames()
        .some(
          (f) =>
            f !== page.mainFrame() &&
            !/nocaptcha/i.test(f.url()) && // invisible risk probe, present on normal pages too
            /verifycenter\/captcha|\/captcha\/|geetest|\/verify[/?]/i.test(f.url()),
        );
      blocked =
        frameHit ||
        looksBlocked(state.text) ||
        /\/(login|passport)([/?]|$)/i.test(new URL(page.url()).pathname + '?');
      if (blocked && headless) break;
      if (state.playing && platform !== 'douyin' && pickMediaResponse(seen)) break;
      if (state.playing && Date.now() > deadline - (headless ? 7000 : 170000)) break;
    }
    // Embedded state in the rendered page (小红书 SSR, 抖音 RENDER_DATA, generic og tags).
    const html = await page.content().catch(() => '');
    for (const s of embeddedStates(html)) merge(extractFromJson(platform, s, want));
    merge(htmlMeta(html, page.url()));
    if (!found.videos.length && !found.images.length && blocked) return 'blocked';
    const cookies = await ctx.cookies(page.url()).catch(() => []);
    const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    await exportCookies(ctx);
    // 抖音 pages preload other feed videos, so only trust the URL from this video's own data.
    const mediaUrl = found.videos[0] || (platform === 'douyin' ? undefined : pickMediaResponse(seen));
    const duration = await page
      .evaluate(() => Math.max(0, ...[...document.querySelectorAll('video')].map((v) => (Number.isFinite(v.duration) ? v.duration : 0))))
      .catch(() => 0);
    if (mediaUrl || found.images.length) return { found, mediaUrl, cookie, duration };
    // Nothing downloadable (encrypted stream or blob-only MSE): record what plays.
    const hasVideo = await page.$('video').catch(() => null);
    if (!hasVideo) return blocked ? 'blocked' : null;
    const recorded = await recordPlaying(page, dir, say, signal);
    return recorded ? { found, cookie, recorded, duration } : null;
  } finally {
    signal.removeEventListener('abort', abort);
    await page.close().catch(() => {});
  }
}

/** MediaRecorder on the page's biggest <video>; if the stream is cross-origin, screenshots it. */
async function recordPlaying(page: import('playwright-core').Page, dir: string, say: Say, signal: AbortSignal): Promise<string | null> {
  const webm = path.join(dir, 'record.webm');
  const out = createWriteStream(webm);
  let bytes = 0;
  await page.exposeFunction('__zomioChunk', (b64: string) => {
    const buf = Buffer.from(b64, 'base64');
    bytes += buf.length;
    out.write(buf);
  }).catch(() => {});
  say('平台不给视频文件，改为在浏览器里边播边录（最多录 2 分钟）…');
  const result = await page
    .evaluate(async (maxSec) => {
      const v = [...document.querySelectorAll('video')].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
      if (!v) return { ok: false, reason: 'no video' };
      v.loop = false;
      v.muted = false;
      v.volume = 1;
      try {
        v.currentTime = 0;
      } catch {}
      await v.play().catch(() => {
        v.muted = true;
        return v.play();
      });
      let stream: MediaStream;
      try {
        stream = (v as HTMLVideoElement & { captureStream(): MediaStream }).captureStream();
      } catch (e) {
        return { ok: false, reason: String(e) };
      }
      const type = ['video/webm;codecs=vp8,opus', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
      const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 5_000_000 });
      const send = window as unknown as { __zomioChunk(b: string): Promise<void> };
      const pending: Promise<void>[] = [];
      rec.ondataavailable = (e) => {
        pending.push(
          e.data.arrayBuffer().then((ab) => {
            let s = '';
            const u = new Uint8Array(ab);
            for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
            return send.__zomioChunk(btoa(s));
          }),
        );
      };
      rec.start(1000);
      await new Promise<void>((resolve) => {
        const stop = () => resolve();
        v.addEventListener('ended', stop, { once: true });
        setTimeout(stop, Math.min(maxSec, Number.isFinite(v.duration) && v.duration > 0 ? v.duration + 0.5 : maxSec) * 1000);
      });
      await new Promise<void>((r) => {
        rec.onstop = () => r();
        rec.stop();
      });
      await Promise.all(pending);
      return { ok: true, reason: '' };
    }, RECORD_SECONDS)
    .catch((e) => ({ ok: false, reason: String(e) }));
  out.end();
  await once(out, 'close');
  if (result.ok && bytes > 10_000) return webm;
  if (signal.aborted) return null;
  // Cross-origin video (tainted canvas): fall back to screenshots, 4 per second, up to 60 s.
  say('录不到视频流，改为逐帧截图（只有画面没有声音）…');
  const el = await page.$('video');
  if (!el) return null;
  await el.evaluate((v: HTMLVideoElement) => {
    v.muted = true;
    v.currentTime = 0;
    return v.play().catch(() => {});
  });
  const framesDir = path.join(dir, 'frames');
  await mkdir(framesDir, { recursive: true });
  const started = Date.now();
  let n = 0;
  while (Date.now() - started < 60000 && !signal.aborted) {
    const ended = await el.evaluate((v: HTMLVideoElement) => v.ended).catch(() => true);
    if (ended) break;
    await el.screenshot({ path: path.join(framesDir, `f${String(n++).padStart(4, '0')}.jpg`), type: 'jpeg', quality: 80 }).catch(() => n--);
    await page.waitForTimeout(150);
  }
  if (n < 4) return null;
  const fps = Math.max(1, Math.round(n / ((Date.now() - started) / 1000)));
  const mp4 = path.join(dir, 'frames.mp4');
  await run(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', String(fps), '-i', path.join(framesDir, 'f%04d.jpg'), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mp4], signal);
  return mp4;
}

// ---------- cache ----------
interface CacheRow {
  asset_ids: string[];
  info: LinkInfo;
}
async function cached(uid: string, key: string): Promise<LinkResult | null> {
  const d = await db();
  const [row] = await d.query<CacheRow>(
    'SELECT asset_ids,info FROM link_imports WHERE user_id=$1 AND url=$2 AND created_at>$3 ORDER BY created_at DESC LIMIT 1',
    [uid, key, new Date(Date.now() - 86_400_000).toISOString()],
  );
  if (!row) return null;
  const assets: AssetRow[] = [];
  for (const aid of row.asset_ids) {
    const a = await ownedAsset(uid, aid).catch(() => null);
    if (!a) return null; // deleted from the library: read the link again
    assets.push(a);
  }
  return { info: row.info, video: assets.find((a) => a.kind === 'video') ?? null, images: assets.filter((a) => a.kind === 'image') };
}
async function remember(uid: string, key: string, r: LinkResult) {
  const ids = [...(r.video ? [r.video.id] : []), ...r.images.map((a) => a.id)];
  await (await db()).query('INSERT INTO link_imports(id,user_id,url,asset_ids,info,created_at) VALUES($1,$2,$3,$4::jsonb,$5::jsonb,$6)', [
    id(), uid, key, JSON.stringify(ids), JSON.stringify(r.info), now(),
  ]);
}

const nameFor = (info: LinkInfo, ext: string) =>
  `${PLATFORM_NAMES[info.platform]} · ${(info.title || info.desc || info.author || '链接视频').replace(/[\r\n\\/:*?"<>|#]+/g, ' ').trim().slice(0, 40)}.${ext}`;

async function saveVideo(uid: string, file: string, info: LinkInfo, signal: AbortSignal, say: Say) {
  say('正在检查视频文件…');
  const playable = await playableVideo(file, signal, info.method === 'record' && file.endsWith('.webm'));
  return createAssetFromFile(uid, nameFor(info, 'mp4'), playable, 'upload');
}
async function saveImages(uid: string, urls: string[], info: LinkInfo, dir: string, say: Say, signal: AbortSignal, cookie?: string) {
  const out: AssetRow[] = [];
  for (const [i, u] of urls.slice(0, 6).entries()) {
    say(`正在下载图片 ${i + 1}/${Math.min(6, urls.length)}…`);
    const raw = path.join(dir, `img${i}.bin`);
    try {
      const { r } = await fetchHops(u, { headers: headersFor(info.platform, DESKTOP_UA, cookie) }, AbortSignal.any([signal, AbortSignal.timeout(60000)]));
      await streamToFile(r, raw, () => {}, '图片');
      // Platforms serve webp/heic/avif; normalise to JPEG.
      const jpg = path.join(dir, `img${i}.jpg`);
      await run(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', raw, '-frames:v', '1', '-q:v', '3', jpg], signal);
      out.push(await createAssetFromFile(uid, nameFor(info, 'jpg').replace(/\.jpg$/, ` ${i + 1}.jpg`), jpg, 'upload'));
    } catch (e) {
      if (signal.aborted) throw e;
    }
  }
  return out;
}

// ---------- entry ----------
const g2 = globalThis as typeof globalThis & { zomioLinkBusy?: Set<string> };
const busy = () => (g2.zomioLinkBusy ??= new Set());

/** Reads one link or local path into the user's library. Throws HttpError with a fix hint. */
export async function readLink(uid: string, rawUrl: string, say: Say, signal: AbortSignal): Promise<LinkResult> {
  need(!busy().has(uid), 429, '上一个链接还在读取，等它读完再发');
  busy().add(uid);
  try {
    return await readLinkInner(uid, rawUrl, say, signal);
  } finally {
    busy().delete(uid);
  }
}

async function readLinkInner(uid: string, rawUrl: string, say: Say, signal: AbortSignal): Promise<LinkResult> {
  // Local files: the server runs on this computer in local mode, so it can read the path.
  if (isLocalPath(rawUrl) || /^file:/i.test(rawUrl)) {
    need(config.mode === 'local', 400, '服务器部署不能读取你电脑上的路径，请把文件拖进输入框上传');
    const p = /^file:/i.test(rawUrl) ? decodeURIComponent(new URL(rawUrl).pathname.replace(/^\/([a-zA-Z]:)/, '$1')) : rawUrl.replace(/^"|"$/g, '');
    const s = await stat(p).catch(() => null);
    need(s?.isFile(), 404, `找不到文件「${p}」。检查路径，或直接把文件拖进输入框`);
    need(s!.size <= 4 * 1024 ** 3, 413, '单个文件不能超过 4 GB');
    const key = 'file:' + p + ':' + s!.size + ':' + s!.mtimeMs;
    const hit = await cached(uid, key);
    if (hit) return hit;
    const dir = await tempDir('local-');
    try {
      say(`正在读取本机文件「${path.basename(p)}」…`);
      const copy = path.join(dir, 'src' + (path.extname(p).toLowerCase() || '.bin'));
      await copyFile(p, copy);
      const info: LinkInfo = { url: p, platform: 'local', method: 'local', title: path.basename(p) };
      const t = await fileTypeFromFile(copy);
      let res: LinkResult;
      if (t?.mime.startsWith('image/')) {
        const jpg = path.join(dir, 'img.jpg');
        await run(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', copy, '-frames:v', '1', '-q:v', '3', jpg], signal);
        res = { info, video: null, images: [await createAssetFromFile(uid, path.basename(p).replace(/\.\w+$/, '.jpg'), jpg, 'upload')] };
      } else {
        const playable = await playableVideo(copy, signal);
        res = { info, video: await createAssetFromFile(uid, path.basename(p).replace(/\.\w+$/, '') + '.mp4', playable, 'upload'), images: [] };
      }
      await remember(uid, key, res);
      return res;
    } finally {
      await removeTemp(dir);
    }
  }

  await assertPublicUrl(rawUrl);
  let url = await resolveShort(rawUrl, signal);
  const platform = platformOf(url);
  if (platform === 'douyin') {
    const canon = douyinCanonical(url);
    need(
      canon,
      400,
      '这个抖音链接里没有具体视频（可能是首页 / 主页 / 搜索页，或短链已失效）。\n怎么改：在抖音里点视频的「分享 → 复制链接」，把整段分享文字粘过来。',
    );
    url = canon ?? url;
  }
  const key = normalizeLink(url);
  const hit = await cached(uid, key);
  if (hit) {
    say('这个链接今天读过，直接用上次的结果');
    return hit;
  }
  const dir = await tempDir('link-');
  const attempts: string[] = [];
  try {
    const info: LinkInfo = { url, platform, method: 'direct' };
    const finish = async (res: LinkResult) => {
      await remember(uid, key, res);
      return res;
    };

    // 1. Direct media file.
    if (/\.(mp4|mov|m4v|webm|mkv|flv|m3u8)(\?|$)/i.test(new URL(url).pathname)) {
      say('正在下载视频文件…');
      const file = path.join(dir, 'direct.bin');
      try {
        await download(url, file, platform, say, signal);
        info.title = decodeURIComponent(path.basename(new URL(url).pathname));
        return await finish({ info, video: await saveVideo(uid, file, info, signal, say), images: [] });
      } catch (e) {
        if (signal.aborted) throw e;
        attempts.push('直接下载：' + (e as Error).message.split('\n')[0]);
      }
    }

    // 2. Page HTML (fast, no browser). Works for many 小红书 notes and sites with og:video.
    say(`正在读取${PLATFORM_NAMES[platform]}页面…`);
    const page = await fromHtml(url, platform, signal);
    if (page) Object.assign(info, page.meta, { url, platform });
    if (page?.videos.length) {
      for (const v of page.videos.slice(0, 3)) {
        try {
          const file = path.join(dir, 'page.bin');
          await download(v, file, platform, say, signal);
          info.method = 'direct';
          return await finish({ info, video: await saveVideo(uid, file, info, signal, say), images: [] });
        } catch (e) {
          if (signal.aborted) throw e;
          attempts.push('页面里的视频地址：' + (e as Error).message.split('\n')[0]);
        }
      }
    } else if (page?.images.length) {
      info.method = 'direct';
      const images = await saveImages(uid, page.images, info, dir, say, signal);
      if (images.length) return await finish({ info, video: null, images });
    }

    // 3. yt-dlp, if installed (great for B 站 / YouTube / TikTok, and 抖音 with cookies).
    const y = await fromYtdlp(url, dir, say, signal);
    if (y) {
      Object.assign(info, Object.fromEntries(Object.entries(y.meta).filter(([, v]) => v !== undefined)), { method: 'ytdlp' as const });
      if (y.subs) info.transcript = srtToText(y.subs);
      return await finish({ info, video: await saveVideo(uid, y.file, info, signal, say), images: [] });
    }
    if (!(await ytdlp())) attempts.push('yt-dlp：没安装（可选）');
    else attempts.push('yt-dlp：没读到');

    // 4–5. Real browser with the logged-in Zomio profile; visible window if a captcha appears.
    let read: BrowserRead | 'blocked' | null = null;
    try {
      read = await withBrowserLock(async () => {
        try {
          let r = await fromBrowser(url, platform, dir, say, signal, process.env.LINK_BROWSER_HEADLESS === 'false' ? false : true);
          if (r === 'blocked') {
            // Second load carries the cookies the first one earned, which is often enough
            // (抖音 still serves aweme/detail behind its slider). Locally the window is visible
            // so the user can solve the challenge; without a display keep the "blocked" verdict.
            const visible = config.mode === 'local' && process.env.LINK_BROWSER_HEADLESS !== 'true';
            r = await fromBrowser(url, platform, dir, say, signal, !visible).catch((e) => {
              if (signal.aborted) throw e;
              return 'blocked' as const;
            });
          }
          return r;
        } finally {
          idleClose();
        }
      });
    } catch (e) {
      if (signal.aborted) throw e;
      attempts.push('浏览器：' + (e as Error).message.split('\n')[0]);
    }
    if (read && read !== 'blocked') {
      const r = read;
      Object.assign(info, Object.fromEntries(Object.entries(r.found.meta).filter(([, v]) => v !== undefined)), { url, platform });
      if (!info.duration && r.duration) info.duration = r.duration;
      if (r.recorded) {
        info.method = 'record';
        return await finish({ info, video: await saveVideo(uid, r.recorded, info, signal, say), images: [] });
      }
      if (r.mediaUrl) {
        info.method = 'browser';
        const candidates = [r.mediaUrl, ...r.found.videos.filter((v) => v !== r.mediaUrl)].slice(0, 4);
        for (const v of candidates) {
          try {
            const file = path.join(dir, 'browser.bin');
            await download(v, file, platform, say, signal, r.cookie);
            return await finish({ info, video: await saveVideo(uid, file, info, signal, say), images: [] });
          } catch (e) {
            if (signal.aborted) throw e;
            attempts.push('浏览器抓到的视频地址：' + (e as Error).message.split('\n')[0]);
          }
        }
      }
      if (r.found.images.length) {
        info.method = 'browser';
        const images = await saveImages(uid, r.found.images, info, dir, say, signal, r.cookie);
        if (images.length) return await finish({ info, video: null, images });
      }
    } else if (read === 'blocked') attempts.push('浏览器：平台要求验证，没有完成');
    else if (!attempts.some((a) => a.startsWith('浏览器'))) attempts.push('浏览器：页面里没找到视频');

    const logged = (await loginState())[platform];
    const loginHint =
      LOGIN_PAGES[platform] && !logged
        ? `点输入框左边的「+」→「登录${PLATFORM_NAMES[platform]}」，在弹出的窗口登录一次，再重新发送；`
        : '';
    throw new HttpError(
      502,
      `没能读取这个${PLATFORM_NAMES[platform]}链接。\n怎么改：${loginHint}或者在手机上把视频录屏，再拖进输入框（拆解效果几乎一样）。\n试过的办法：${attempts.join('；') || '无'}`,
    );
  } finally {
    await removeTemp(dir);
  }
}

/** SRT → "[12.3s] 台词" lines. */
export function srtToText(srt: string) {
  const out: string[] = [];
  for (const block of srt.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n').filter(Boolean);
    const t = lines.find((l) => /-->/.test(l));
    if (!t) continue;
    const m = t.match(/(\d+):(\d+):(\d+)[,.](\d+)/);
    const sec = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : 0;
    const text = lines.slice(lines.indexOf(t) + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (text && out[out.length - 1]?.endsWith(text) !== true) out.push(`[${sec.toFixed(1)}s] ${text}`);
  }
  return out.join('\n').slice(0, 6000);
}

/** For the status endpoint: what this computer can do. */
export async function linkCapabilities() {
  const y = await ytdlp();
  return {
    local: config.mode === 'local',
    ytdlp: y?.version ?? null,
    browser: browserPath() ? path.basename(browserPath()!) : null,
    logins: await loginState(),
    loginOpen: loginWindowOpen(),
    platforms: Object.keys(LOGIN_PAGES) as LinkPlatform[],
  };
}
