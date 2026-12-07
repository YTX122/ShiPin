// Link detection shared by the composer (to show "will read this link") and the server
// (to actually read it). Pure functions only; unit-tested.

export type LinkPlatform =
  | 'douyin'
  | 'xiaohongshu'
  | 'kuaishou'
  | 'bilibili'
  | 'tiktok'
  | 'youtube'
  | 'weibo'
  | 'wechat'
  | 'local'
  | 'web';

export const PLATFORM_NAMES: Record<LinkPlatform, string> = {
  douyin: '抖音',
  xiaohongshu: '小红书',
  kuaishou: '快手',
  bilibili: 'B 站',
  tiktok: 'TikTok',
  youtube: 'YouTube',
  weibo: '微博',
  wechat: '视频号',
  local: '本机文件',
  web: '网页',
};

/** What the page said about the video, passed to the model next to the frames. */
export interface LinkInfo {
  url: string;
  platform: LinkPlatform;
  title?: string;
  author?: string;
  desc?: string;
  music?: string;
  tags?: string[];
  likes?: number;
  comments?: number;
  shares?: number;
  collects?: number;
  duration?: number;
  // How the media was obtained: direct file, yt-dlp, browser network capture, in-page recording.
  method: 'direct' | 'ytdlp' | 'browser' | 'record' | 'local';
  transcript?: string;
  note?: string;
}

const HOSTS: [RegExp, LinkPlatform][] = [
  [/(^|\.)(douyin\.com|iesdouyin\.com|douyinvod\.com|amemv\.com)$/i, 'douyin'],
  [/(^|\.)(xiaohongshu\.com|xhslink\.com|xhscdn\.com)$/i, 'xiaohongshu'],
  [/(^|\.)(kuaishou\.com|chenzhongtech\.com|gifshow\.com|kwai\.com)$/i, 'kuaishou'],
  [/(^|\.)(bilibili\.com|b23\.tv)$/i, 'bilibili'],
  [/(^|\.)(tiktok\.com)$/i, 'tiktok'],
  [/(^|\.)(youtube\.com|youtu\.be)$/i, 'youtube'],
  [/(^|\.)(weibo\.com|weibo\.cn)$/i, 'weibo'],
  [/(^|\.)(channels\.weixin\.qq\.com|weixin\.qq\.com)$/i, 'wechat'],
];

export function platformOf(url: string): LinkPlatform {
  if (/^file:/i.test(url) || isLocalPath(url)) return 'local';
  try {
    const host = new URL(url).hostname;
    return HOSTS.find(([re]) => re.test(host))?.[1] ?? 'web';
  } catch {
    return 'web';
  }
}

/** Windows drive paths (C:\a\b.mp4, "D:/x.mov") and UNC paths. POSIX absolute paths too. */
export function isLocalPath(s: string) {
  return /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\[^\\]+\\/.test(s) || /^\/[^\s/][^\s]*\.\w{2,5}$/.test(s);
}

const MEDIA_EXT = /\.(mp4|mov|m4v|webm|mkv|avi|flv|m3u8|png|jpe?g|webp)$/i;

/**
 * Finds links in free text, including app share blurbs such as
 * "7.43 复制打开抖音，看看【xx的作品】… https://v.douyin.com/AbC12/ a@B.go 05/21".
 * Returns at most `max` unique links, platform links before generic web pages.
 */
export function findLinks(text: string, max = 3): string[] {
  const out: string[] = [];
  const push = (u: string) => {
    if (!out.includes(u)) out.push(u);
  };
  // URLs: stop at whitespace, CJK, full-width punctuation and common closing brackets.
  for (const m of text.matchAll(
    /https?:\/\/[^\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef"'<>()[\]{}，。！？【】]+/gi,
  )) {
    const u = m[0].replace(/[.,;:!?)\]}'"]+$/, '');
    try {
      const parsed = new URL(u);
      if (parsed.hostname.includes('.') || parsed.hostname === 'localhost') push(parsed.toString());
    } catch {}
  }
  // Bare share domains people paste without the scheme.
  for (const m of text.matchAll(
    /(?<![\w/.])((?:v\.douyin\.com|xhslink\.com|b23\.tv|v\.kuaishou\.com|youtu\.be)\/[\w\-/]+)/gi,
  ))
    if (!out.some((u) => u.includes(m[1]))) push('https://' + m[1]);
  // Local file paths, quoted or not, ending with a media extension. Unquoted paths may contain
  // spaces (Windows "复制文件地址" gives D:\素材\参考 视频.mp4), so match lazily up to the extension.
  for (const m of text.matchAll(
    /"([a-zA-Z]:[\\/][^"\r\n]+?)"|(?<![\w])([a-zA-Z]:[\\/][^"<>|?*\r\n]*?\.(?:mp4|mov|m4v|webm|mkv|avi|flv|png|jpe?g|webp))(?![\w])/gi,
  )) {
    const p = (m[1] || m[2]).trim();
    if (MEDIA_EXT.test(p)) push(p);
  }
  for (const m of text.matchAll(/file:\/\/\/[^\s"<>]+/gi)) push(m[0]);
  const rank = (u: string) => (platformOf(u) === 'web' ? 1 : 0);
  return out.sort((a, b) => rank(a) - rank(b)).slice(0, max);
}

/** Canonical form for caching: lower-case host, no tracking parameters or fragments. */
export function normalizeLink(url: string): string {
  if (platformOf(url) === 'local') return url.trim();
  try {
    const u = new URL(url);
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    for (const k of [...u.searchParams.keys()])
      // Keep xsec_token (小红书 needs it to open a note) and modal_id (抖音精选 video id).
      if (/^(utm_|share_|spm|vd_source|is_from|timestamp|app_platform|ignore|enter_from|previous_page)/i.test(k))
        u.searchParams.delete(k);
    return u.toString();
  } catch {
    return url;
  }
}

/** Removes links from the user's message text so the model sees only their actual request. */
export function stripLinks(text: string, links: string[]) {
  let t = text;
  for (const l of links) t = t.split(l).join(' ');
  // Share blurbs: "7.43 复制打开抖音，看看【…】" and trailing "a@B.go 05/21" codes.
  t = t
    .replace(/\d+\.\d+\s*复制打开(抖音|快手|小红书)[，,]?\s*看看/g, ' ')
    .replace(/[a-zA-Z]{1,3}@[a-zA-Z]{1,3}\.[a-zA-Z]{2,3}\s*\d{2}\/\d{2}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t;
}

/** One paragraph handed to the model: what the page said and how we got the media. */
export function linkSummary(l: LinkInfo) {
  const n = (v?: number) =>
    v === undefined ? '' : v >= 10000 ? (v / 10000).toFixed(1) + ' 万' : String(v);
  const lines = [
    `来源：${PLATFORM_NAMES[l.platform]}${l.platform === 'local' ? '' : '（' + l.url + '）'}`,
    l.title && `标题：${l.title}`,
    l.author && `作者：${l.author}`,
    l.desc && l.desc !== l.title && `文案：${l.desc.slice(0, 600)}`,
    l.tags?.length && `话题：${l.tags.slice(0, 12).map((t) => '#' + t).join(' ')}`,
    l.music && `背景音乐：${l.music}`,
    [l.likes, l.comments, l.collects, l.shares].some((v) => v !== undefined) &&
      `数据：${[
        l.likes !== undefined && '赞 ' + n(l.likes),
        l.comments !== undefined && '评论 ' + n(l.comments),
        l.collects !== undefined && '收藏 ' + n(l.collects),
        l.shares !== undefined && '分享 ' + n(l.shares),
      ]
        .filter(Boolean)
        .join('，')}`,
    l.method === 'record' &&
      '注意：这段视频平台不给原文件，是在浏览器里边播边录下来的，画质和剪辑点时间可能略有偏差。',
    l.note,
  ];
  return lines.filter(Boolean).join('\n');
}
