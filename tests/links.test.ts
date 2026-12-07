import { it, expect, describe } from 'vitest';
import { findLinks, platformOf, normalizeLink, stripLinks, linkSummary, isLocalPath } from '../src/shared/links';
import {
  extractFromJson,
  embeddedStates,
  htmlMeta,
  pickMediaResponse,
  cookiesTxt,
  douyinCanonical,
  parseLooseJson,
  ytdlpMeta,
} from '../src/server/link-parse';
import { assertPublicUrl, srtToText } from '../src/server/linkfetch';
import { requestedWindow } from '../src/server/vision';
import { metricsSummary, systemPrompt } from '../src/shared/director';

describe('finding links in what people paste', () => {
  it('pulls the short link out of a 抖音 share blurb', () => {
    const blurb =
      '7.43 复制打开抖音，看看【疯和自由的作品】心跳加速 肾上腺素爆表 # 张雪机车 https://v.douyin.com/iAbC12xY/ a@B.go 05/21 帮我一比一拆解';
    expect(findLinks(blurb)).toEqual(['https://v.douyin.com/iAbC12xY/']);
    expect(stripLinks(blurb, findLinks(blurb))).not.toMatch(/https|复制打开|a@B\.go/);
    expect(stripLinks(blurb, findLinks(blurb))).toContain('帮我一比一拆解');
  });
  it('stops at Chinese text and full-width punctuation', () => {
    expect(findLinks('打开链接去看视频，https://www.douyin.com/video/7639244573378561017，帮我拆解')).toEqual([
      'https://www.douyin.com/video/7639244573378561017',
    ]);
  });
  it('handles 小红书 links with xsec_token and bare share domains', () => {
    const t = '看这个 http://xhslink.com/a/AbCdEf 还有 b23.tv/xYz123';
    expect(findLinks(t)).toEqual(['http://xhslink.com/a/AbCdEf', 'https://b23.tv/xYz123']);
    const x = 'https://www.xiaohongshu.com/explore/6ab1f843000000003003edc6?xsec_token=AB3W=&xsec_source=pc_feed';
    expect(normalizeLink(x)).toContain('xsec_token=AB3W');
  });
  it('finds local video paths, quoted or not', () => {
    expect(findLinks('拆一下 D:\\素材\\参考 视频.mp4')).toEqual(['D:\\素材\\参考 视频.mp4']);
    expect(findLinks('D:\\a.mp4 和 D:\\b.mov')).toEqual(['D:\\a.mp4', 'D:\\b.mov']);
    expect(findLinks('拆一下 "D:\\素材\\参考 视频.mp4" 谢谢')).toEqual(['D:\\素材\\参考 视频.mp4']);
    expect(findLinks('C:/Users/me/Videos/a.MOV')).toEqual(['C:/Users/me/Videos/a.MOV']);
    expect(isLocalPath('C:\\a\\b.mp4')).toBe(true);
    expect(findLinks('C:\\notes\\readme.txt')).toEqual([]);
  });
  it('puts platform links before ordinary pages and dedupes', () => {
    expect(
      findLinks('https://example.com/a https://www.douyin.com/video/123456789 https://example.com/a'),
    ).toEqual(['https://www.douyin.com/video/123456789', 'https://example.com/a']);
  });
  it('recognises platforms by host', () => {
    expect(platformOf('https://v.douyin.com/x/')).toBe('douyin');
    expect(platformOf('https://www.iesdouyin.com/share/video/1/')).toBe('douyin');
    expect(platformOf('https://xhslink.com/a/b')).toBe('xiaohongshu');
    expect(platformOf('https://www.bilibili.com/video/BV1')).toBe('bilibili');
    expect(platformOf('https://evil-douyin.com/x')).toBe('web');
    expect(platformOf('D:\\a.mp4')).toBe('local');
  });
  it('reduces every 抖音 URL shape to one id', () => {
    for (const u of [
      'https://www.douyin.com/video/7639244573378561017?previous_page=app',
      'https://www.douyin.com/jingxuan?modal_id=7639244573378561017',
      'https://www.iesdouyin.com/share/video/7639244573378561017/?region=CN',
    ])
      expect(douyinCanonical(u)).toBe('https://www.douyin.com/video/7639244573378561017');
    expect(douyinCanonical('https://www.douyin.com/')).toBeNull();
  });
});

describe('extracting video URLs and page text', () => {
  const aweme = {
    aweme_detail: {
      aweme_id: '7639244573378561017',
      desc: '心跳加速\n#张雪机车 #820rr',
      author: { nickname: '疯和自由' },
      music: { title: '原声', author: '疯和自由' },
      statistics: { digg_count: 12345, comment_count: 67, share_count: 8, collect_count: 90 },
      text_extra: [{ hashtag_name: '张雪机车' }, { hashtag_name: '820rr' }],
      video: {
        duration: 60094,
        bit_rate: [
          { is_h265: 1, play_addr: { height: 1080, url_list: ['https://v.douyinvod.com/h265'] }, bit_rate: 3e6 },
          { is_h265: 0, play_addr: { height: 1080, url_list: ['https://v.douyinvod.com/h264-1080'] }, bit_rate: 2e6 },
          { is_h265: 0, play_addr: { height: 720, url_list: ['https://v.douyinvod.com/h264-720'] }, bit_rate: 1e6 },
        ],
        play_addr: { url_list: ['http://v.douyinvod.com/fallback'] },
      },
    },
  };
  it('reads a 抖音 aweme detail: H.264 first, numbers and tags', () => {
    const x = extractFromJson('douyin', aweme)!;
    expect(x.videos[0]).toBe('https://v.douyinvod.com/h264-1080');
    expect(x.videos).toContain('https://v.douyinvod.com/fallback');
    expect(x.meta).toMatchObject({ author: '疯和自由', likes: 12345, duration: 60.094, tags: ['张雪机车', '820rr'] });
  });
  it('ignores other videos in a feed when the link names one', () => {
    const feed = { aweme_list: [{ ...aweme.aweme_detail, aweme_id: '111' }, aweme.aweme_detail] };
    expect(extractFromJson('douyin', feed, '222')).toBeNull();
    expect(extractFromJson('douyin', feed, '7639244573378561017')?.meta.author).toBe('疯和自由');
  });
  it('reads a 小红书 image note from noteDetailMap, not a feed card', () => {
    const html = `<script>window.__INITIAL_STATE__={"feed":{"feeds":[{"noteId":"zzz","type":"normal","interactInfo":{"likedCount":"1"}}]},"note":{"noteDetailMap":{"abc":{"note":{"noteId":"abc","type":"normal","title":"找边牧","desc":"你可以吗","user":{"nickname":"大耳朵"},"interactInfo":{"likedCount":"3.4万","commentCount":"418"},"tagList":[{"name":"小狗"}],"imageList":[{"urlDefault":"http://sns-webpic-qc.xhscdn.com/1.webp"},{"urlDefault":"http://sns-webpic-qc.xhscdn.com/2.webp"}],"video":undefined}}}}}</script>`;
    const states = embeddedStates(html);
    expect(states).toHaveLength(1);
    const x = extractFromJson('xiaohongshu', states[0])!;
    expect(x.meta).toMatchObject({ title: '找边牧', author: '大耳朵', likes: 34000, comments: 418, tags: ['小狗'] });
    expect(x.images).toEqual(['https://sns-webpic-qc.xhscdn.com/1.webp', 'https://sns-webpic-qc.xhscdn.com/2.webp']);
  });
  it('reads a 小红书 video note, h264 stream first', () => {
    const state = {
      note: {
        noteDetailMap: {
          v: {
            note: {
              noteId: 'v',
              type: 'video',
              title: 't',
              imageList: [{ urlDefault: 'https://x/cover.jpg' }],
              video: {
                media: {
                  stream: {
                    h265: [{ masterUrl: 'https://sns-video-bd.xhscdn.com/stream/h265.mp4' }],
                    h264: [{ masterUrl: 'https://sns-video-bd.xhscdn.com/stream/h264.mp4', backupUrls: ['https://b/h264.mp4'] }],
                  },
                },
              },
            },
          },
        },
      },
    };
    const x = extractFromJson('xiaohongshu', state)!;
    expect(x.videos[0]).toContain('h264');
    expect(x.images).toEqual([]);
  });
  it('parses JS state with undefined values', () => {
    expect(parseLooseJson('{"a":undefined,"b":[undefined,1]}')).toEqual({ a: null, b: [null, 1] });
  });
  it('falls back to og tags and <video src>, skipping blobs and loading clips', () => {
    const html = `<title>T &amp; Co</title><meta property="og:description" content="desc"><meta property="og:video" content="/v/clip.mp4"><video src="blob:https://x/1"></video><source src="https://lf-douyin-pc-web.douyinstatic.com/obj/douyin-pc-web/uuu_265.mp4">`;
    const x = htmlMeta(html, 'https://site.example/page');
    expect(x.meta).toEqual({ title: 'T & Co', desc: 'desc' });
    expect(x.videos).toEqual(['https://site.example/v/clip.mp4']);
  });
  it('picks the real stream from network traffic', () => {
    expect(
      pickMediaResponse([
        { url: 'https://lf-douyin-pc-web.douyinstatic.com/obj/douyin-pc-web/uuu_265.mp4', type: 'video/mp4', length: 199164 },
        { url: 'https://cdn.example/small.mp4', type: 'video/mp4', length: 10 },
        { url: 'https://cdn.example/big.mp4?x=1', type: 'video/mp4', length: 9e6 },
        { url: 'https://cdn.example/seg1.ts', type: 'video/mp2t', length: 9e9 },
      ]),
    ).toBe('https://cdn.example/big.mp4?x=1');
    expect(
      pickMediaResponse([
        { url: 'https://cdn.example/big.mp4', type: 'video/mp4', length: 9e6 },
        { url: 'https://cdn.example/index.m3u8', type: 'application/vnd.apple.mpegurl', length: 300 },
      ]),
    ).toBe('https://cdn.example/index.m3u8');
  });
  it('maps yt-dlp info.json', () => {
    expect(ytdlpMeta({ title: 'MV', uploader: '索尼', like_count: 5, duration: 212.3, tags: ['a', 1] })).toMatchObject({
      title: 'MV',
      author: '索尼',
      likes: 5,
      duration: 212.3,
      tags: ['a'],
    });
  });
});

describe('plumbing', () => {
  it('writes a Netscape cookies.txt yt-dlp accepts', () => {
    const t = cookiesTxt([
      { name: 'sessionid', value: 'abc', domain: '.douyin.com', path: '/', expires: 1893456000.5, secure: true, httpOnly: true },
      { name: 'bad', value: 'a\tb', domain: 'x.com', path: '/', expires: -1, secure: false },
    ]);
    expect(t.split('\n')[0]).toBe('# Netscape HTTP Cookie File');
    expect(t).toContain('#HttpOnly_.douyin.com\tTRUE\t/\tTRUE\t1893456000\tsessionid\tabc');
    expect(t).not.toContain('bad');
  });
  it('refuses private and local addresses', async () => {
    for (const u of ['http://127.0.0.1:3000/', 'http://192.168.1.2/a.mp4', 'http://[::1]/', 'http://10.0.0.1/', 'file:///etc/passwd', 'http://user:pw@example.com/'])
      await expect(assertPublicUrl(u)).rejects.toThrow();
  });
  it('turns SRT into timed lines', () => {
    expect(srtToText('1\n00:00:01,200 --> 00:00:02,000\n<i>你好</i>\n\n2\n00:01:05,000 --> 00:01:06,000\n世界\n')).toBe(
      '[1.2s] 你好\n[65.0s] 世界',
    );
  });
  it('summarises link info for the model', () => {
    const s = linkSummary({
      url: 'https://www.douyin.com/video/1',
      platform: 'douyin',
      method: 'record',
      title: '标题',
      desc: '文案',
      likes: 123456,
      tags: ['机车'],
    });
    expect(s).toContain('来源：抖音');
    expect(s).toContain('赞 12.3 万');
    expect(s).toContain('#机车');
    expect(s).toContain('边播边录');
  });
});

describe('analysis text for the model', () => {
  it('states coverage, flashes and the sound limit', () => {
    const m = {
      analyzed: 10, duration: 10, cuts: 2, avgShot: 3.3, minShot: 2, maxShot: 5, cutsPerMinute: 12,
      width: 720, height: 1280, fps: 30, hasAudio: true, frameTimes: [1], cutTimes: [2, 5.5],
      decodedFrames: 300, flashes: 2,
    };
    expect(metricsSummary(m)).toContain('逐帧扫描 300 帧');
    expect(metricsSummary(m)).toContain('2 处闪帧');
    expect(metricsSummary(m)).toContain('没有听辨');
    expect(metricsSummary(m, { transcript: true })).toContain('自动转写');
  });
  it('narrows the analysis when the user names a range', () => {
    expect(requestedWindow('拆解这条视频前 30 秒的运镜')).toBe(30);
    expect(requestedWindow('看开头15s')).toBe(15);
    expect(requestedWindow('first 20 seconds please')).toBe(20);
    expect(requestedWindow('15 秒摩托车宣传片')).toBeNull();
    expect(requestedWindow('前 1 秒')).toBeNull();
  });
  it('asks for a shot-by-shot table in video mode', () => {
    expect(systemPrompt({ intent: 'video' })).toContain('逐镜拆解');
    expect(systemPrompt({ intent: 'video' })).toContain('一比一复刻');
  });
});
