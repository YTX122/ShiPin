// Pure extraction of video URLs and page metadata from what a platform page loads:
// API JSON (抖音 aweme detail), embedded state (小红书 __INITIAL_STATE__, 抖音 RENDER_DATA),
// yt-dlp info.json and generic <meta> tags. No I/O here; unit-tested.
import type { LinkInfo, LinkPlatform } from '../shared/links';

export interface Extracted {
  meta: Partial<LinkInfo>;
  videos: string[]; // best first
  images: string[]; // 图文笔记 / 图集
}
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const m = v.trim().match(/^([\d.]+)\s*(万|w|k|千)?\+?$/i);
    if (m) {
      const n = Number(m[1]) * (m[2] === '万' || m[2]?.toLowerCase() === 'w' ? 10000 : m[2] ? 1000 : 1);
      return Number.isFinite(n) ? Math.round(n) : undefined;
    }
  }
  return undefined;
};
const httpUrl = (v: unknown) => {
  const s = str(v);
  if (!s) return undefined;
  const u = s.startsWith('//') ? 'https:' + s : s;
  return /^https?:\/\//i.test(u) ? u.replace(/^http:\/\//i, 'https://') : undefined;
};
const urls = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(httpUrl).filter((x): x is string => !!x) : [];

/** Depth-first walk with a node budget, so a huge state blob cannot stall the server. */
function walk(root: unknown, visit: (o: Obj) => boolean | void, budget = 200_000) {
  const stack: unknown[] = [root];
  let n = 0;
  while (stack.length && n++ < budget) {
    const v = stack.pop();
    if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
    else if (isObj(v)) {
      if (visit(v) === true) return;
      for (const k of Object.keys(v)) stack.push(v[k]);
    }
  }
}

/** Loading / logo clips that pages play before (or instead of) the real video. */
export const isPlaceholderMedia = (u: string) =>
  /douyinstatic\.com\/obj\/douyin-pc-web|\/uuu_\d+\.mp4|loading|placeholder|\/static\//i.test(u);

// ---------- 抖音 ----------
function douyinAweme(root: unknown, wantId?: string): Extracted | null {
  let found: Obj | null = null;
  walk(root, (o) => {
    const id = o.aweme_id ?? o.awemeId;
    // Feeds and "related" lists hold other videos; only the one the link points at counts.
    if (wantId && String(id) !== wantId) return;
    if ((typeof id === 'string' || typeof id === 'number') && (isObj(o.video) || Array.isArray(o.images))) {
      found = o;
      return true;
    }
  });
  if (!found) return null;
  const a = found as Obj;
  const v = (isObj(a.video) ? a.video : {}) as Obj;
  const videos: string[] = [];
  // Prefer H.264 renditions ≤ 1080p from bit_rate, then play_addr.
  const rates = (Array.isArray(v.bit_rate) ? v.bit_rate : Array.isArray(v.bitRateList) ? v.bitRateList : [])
    .filter(isObj)
    .map((r) => ({
      h265: Number(r.is_h265 ?? r.isH265 ?? 0) === 1 || /265|bytevc1/i.test(String(r.gear_name ?? r.gearName ?? '')),
      height: Number((isObj(r.play_addr) ? r.play_addr.height : r.height) ?? 0),
      bitrate: Number(r.bit_rate ?? r.bitRate ?? 0),
      list: [
        ...urls(isObj(r.play_addr) ? r.play_addr.url_list : undefined),
        ...(Array.isArray(r.playAddr) ? r.playAddr.filter(isObj).map((p) => httpUrl(p.src)) : []),
      ].filter((x): x is string => !!x),
    }))
    .filter((r) => r.list.length)
    .sort(
      (x, y) =>
        Number(x.h265) - Number(y.h265) ||
        Number(y.height <= 1080) - Number(x.height <= 1080) ||
        y.bitrate - x.bitrate,
    );
  for (const r of rates) videos.push(...r.list);
  if (isObj(v.play_addr)) videos.push(...urls(v.play_addr.url_list));
  if (Array.isArray(v.playAddr)) videos.push(...v.playAddr.filter(isObj).map((p) => httpUrl(p.src)).filter((x): x is string => !!x));
  if (isObj(v.play_addr_h264)) videos.push(...urls(v.play_addr_h264.url_list));
  const images: string[] = [];
  if (Array.isArray(a.images))
    for (const im of a.images.filter(isObj)) {
      const list = urls(im.url_list ?? im.urlList);
      if (list[0]) images.push(list[list.length - 1] || list[0]);
    }
  const s = (isObj(a.statistics) ? a.statistics : isObj(a.stats) ? a.stats : {}) as Obj;
  const author = (isObj(a.author) ? a.author : isObj(a.authorInfo) ? a.authorInfo : {}) as Obj;
  const music = (isObj(a.music) ? a.music : {}) as Obj;
  const tags = (Array.isArray(a.text_extra) ? a.text_extra : Array.isArray(a.textExtra) ? a.textExtra : [])
    .filter(isObj)
    .map((t) => str(t.hashtag_name ?? t.hashtagName))
    .filter((x): x is string => !!x);
  const dur = num(v.duration ?? a.duration);
  return {
    meta: {
      title: str(a.preview_title) ?? str(a.desc)?.split('\n')[0].slice(0, 80),
      desc: str(a.desc),
      author: str(author.nickname),
      music: [str(music.title), str(music.author)].filter(Boolean).join(' - ') || undefined,
      tags: tags.length ? tags : undefined,
      likes: num(s.digg_count ?? s.diggCount),
      comments: num(s.comment_count ?? s.commentCount),
      shares: num(s.share_count ?? s.shareCount),
      collects: num(s.collect_count ?? s.collectCount),
      // Douyin reports milliseconds.
      duration: dur ? (dur > 1000 ? dur / 1000 : dur) : undefined,
    },
    videos: [...new Set(videos)],
    images,
  };
}

// ---------- 小红书 ----------
function xhsNote(root: unknown): Extracted | null {
  let note: Obj | null = null;
  // The note page keeps the opened note in note.noteDetailMap[id].note; feed cards elsewhere in
  // the same state look similar but have no imageList/video, so they must not win.
  const map = isObj(root) && isObj(root.note) && isObj(root.note.noteDetailMap) ? root.note.noteDetailMap : null;
  if (map)
    for (const v of Object.values(map))
      if (isObj(v) && isObj(v.note) && (Array.isArray(v.note.imageList) || isObj(v.note.video))) {
        note = v.note;
        break;
      }
  if (!note)
    walk(root, (o) => {
      if ((o.noteId || o.note_id) && (Array.isArray(o.imageList) || isObj(o.video)) && (o.type === 'video' || o.type === 'normal')) {
        note = o;
        return true;
      }
    });
  if (!note) return null;
  const n = note as Obj;
  const videos: string[] = [];
  walk(n.video, (o) => {
    const u = httpUrl(o.masterUrl ?? o.master_url);
    if (u) videos.push(u);
    for (const b of urls(o.backupUrls ?? o.backup_urls)) videos.push(b);
  });
  // h264 streams first: walk() visits keys in order, but h265/av1 may come first in the blob.
  videos.sort((x, y) => Number(/h265|hevc|av1/i.test(x)) - Number(/h265|hevc|av1/i.test(y)));
  const images = (Array.isArray(n.imageList) ? n.imageList : [])
    .filter(isObj)
    .map((im) => httpUrl(im.urlDefault ?? im.url_default ?? im.url) ?? urls((im.infoList as Obj[] | undefined)?.map((x) => x.url))[0])
    .filter((x): x is string => !!x);
  const i = (isObj(n.interactInfo) ? n.interactInfo : {}) as Obj;
  const user = (isObj(n.user) ? n.user : {}) as Obj;
  const tags = (Array.isArray(n.tagList) ? n.tagList : [])
    .filter(isObj)
    .map((t) => str(t.name))
    .filter((x): x is string => !!x);
  return {
    meta: {
      title: str(n.title),
      desc: str(n.desc),
      author: str(user.nickname ?? user.nickName),
      tags: tags.length ? tags : undefined,
      likes: num(i.likedCount),
      comments: num(i.commentCount),
      shares: num(i.shareCount),
      collects: num(i.collectedCount),
    },
    videos: [...new Set(videos)],
    images: n.type === 'video' ? [] : images,
  };
}

/** Platform state or API JSON → what we know. Returns null when nothing recognisable. */
export function extractFromJson(platform: LinkPlatform, data: unknown, wantId?: string): Extracted | null {
  if (platform === 'douyin') return douyinAweme(data, wantId);
  if (platform === 'xiaohongshu') return xhsNote(data);
  return douyinAweme(data) ?? xhsNote(data);
}

/** 小红书 state is JS, not JSON: `undefined` literals must become null before parsing. */
export function parseLooseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {}
  try {
    return JSON.parse(text.replace(/:\s*undefined\b/g, ':null').replace(/\[\s*undefined\b/g, '[null'));
  } catch {
    return null;
  }
}

/** Pulls embedded state blobs out of HTML: __INITIAL_STATE__, RENDER_DATA, _ROUTER_DATA, NEXT_DATA. */
export function embeddedStates(html: string): unknown[] {
  const out: unknown[] = [];
  for (const m of html.matchAll(/window\.(__INITIAL_STATE__|_ROUTER_DATA|__INITIAL_SSR_STATE__|__NUXT__)\s*=\s*([\s\S]*?)<\/script>/g)) {
    const v = parseLooseJson(m[2].trim().replace(/;\s*$/, ''));
    if (v) out.push(v);
  }
  const rd = html.match(/<script[^>]+id="RENDER_DATA"[^>]*>([\s\S]*?)<\/script>/);
  if (rd)
    try {
      out.push(JSON.parse(decodeURIComponent(rd[1])));
    } catch {}
  const nd = html.match(/<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (nd) {
    const v = parseLooseJson(nd[1]);
    if (v) out.push(v);
  }
  return out;
}

const decodeEntities = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** og:* / twitter:* / <title> / <video src> from plain HTML. */
export function htmlMeta(html: string, base: string): Extracted {
  const meta: Record<string, string> = {};
  for (const m of html.matchAll(/<meta\s+[^>]*>/gi)) {
    const tag = m[0];
    const key = tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase();
    const content = tag.match(/content\s*=\s*["']([^"']*)["']/i)?.[1];
    if (key && content && !meta[key]) meta[key] = decodeEntities(content);
  }
  const abs = (u?: string) => {
    if (!u) return undefined;
    try {
      return httpUrl(new URL(decodeEntities(u), base).toString());
    } catch {
      return undefined;
    }
  };
  const videos = [
    meta['og:video:secure_url'],
    meta['og:video:url'],
    meta['og:video'],
    meta['twitter:player:stream'],
    ...[...html.matchAll(/<(?:video|source)\s[^>]*src\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]),
  ]
    .map(abs)
    .filter((x): x is string => !!x && !x.startsWith('blob:') && !isPlaceholderMedia(x));
  const title =
    meta['og:title'] || meta['twitter:title'] || decodeEntities(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim() || '');
  return {
    meta: {
      title: title || undefined,
      desc: meta['og:description'] || meta['description'] || undefined,
    },
    videos: [...new Set(videos)],
    images: [],
  };
}

/** yt-dlp --dump-json / info.json → metadata. */
export function ytdlpMeta(info: Obj): Partial<LinkInfo> {
  const tags = Array.isArray(info.tags) ? info.tags.map(str).filter((x): x is string => !!x) : [];
  return {
    title: str(info.title) ?? str(info.fulltitle),
    desc: str(info.description),
    author: str(info.uploader) ?? str(info.channel) ?? str(info.creator),
    music: [str(info.track), str(info.artist)].filter(Boolean).join(' - ') || undefined,
    tags: tags.length ? tags.slice(0, 20) : undefined,
    likes: num(info.like_count),
    comments: num(info.comment_count),
    shares: num(info.repost_count),
    duration: num(info.duration),
  };
}

/** Network responses seen while the page played: which ones are the actual video. */
export function pickMediaResponse(
  seen: { url: string; type: string; length: number }[],
): string | undefined {
  const isPlaceholder = (u: string) => isPlaceholderMedia(u) || /bgm/i.test(u);
  const media = seen.filter(
    (r) =>
      !isPlaceholder(r.url) &&
      (/^video\/|mpegurl/i.test(r.type) || /\.(mp4|m3u8|webm|mov)(\?|$)/i.test(r.url) || /douyinvod|\/aweme\/v1\/play|sns-video|xhscdn\.com\/stream/i.test(r.url)),
  );
  // HLS playlist beats segments; otherwise the biggest declared file (range requests report
  // the full size in content-range, which callers pass as length).
  const m3u8 = media.find((r) => /mpegurl/i.test(r.type) || /\.m3u8(\?|$)/i.test(r.url));
  if (m3u8) return m3u8.url;
  const files = media.filter((r) => !/\.(ts|m4s)(\?|$)/i.test(r.url));
  return files.sort((a, b) => b.length - a.length)[0]?.url;
}

/** Netscape cookies.txt for yt-dlp, from browser cookies. */
export function cookiesTxt(
  cookies: { name: string; value: string; domain: string; path: string; expires: number; secure: boolean; httpOnly?: boolean }[],
) {
  const lines = ['# Netscape HTTP Cookie File', '# Exported by Zomio from its own browser profile', ''];
  for (const c of cookies) {
    if (/[\t\r\n]/.test(c.name + c.value)) continue;
    const domain = (c.httpOnly ? '#HttpOnly_' : '') + c.domain;
    lines.push(
      [
        domain,
        c.domain.startsWith('.') ? 'TRUE' : 'FALSE',
        c.path || '/',
        c.secure ? 'TRUE' : 'FALSE',
        c.expires > 0 ? Math.floor(c.expires) : 0,
        c.name,
        c.value,
      ].join('\t'),
    );
  }
  return lines.join('\n') + '\n';
}

/** 抖音 links come in many shapes; all of them reduce to a video (or note) id. */
export const douyinId = (url: string) => douyinCanonical(url)?.match(/(\d{8,})$/)?.[1];
export function douyinCanonical(url: string): string | null {
  try {
    const u = new URL(url);
    const id =
      u.searchParams.get('modal_id') ||
      u.searchParams.get('vid') ||
      u.pathname.match(/\/(?:video|note|share\/video|share\/note|slides)\/(\d{8,})/)?.[1];
    if (!id) return null;
    const kind = /\/(note|share\/note|slides)\//.test(u.pathname) ? 'note' : 'video';
    return `https://www.douyin.com/${kind}/${id}`;
  } catch {
    return null;
  }
}
