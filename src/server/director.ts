// AI 编导 API: conversations with history, streamed replies, skills library, style cards.
// Text calls never touch the video generation quota; they have their own rate limits.
import { z } from 'zod';
import { db, id, now, audit } from './db';
import { HttpError, need } from './errors';
import { ownedAsset, type AssetRow } from './media';
import { streamObject } from './storage';
import { currentCapabilities } from './video-service';
import {
  listChatModels,
  pickModel,
  streamChat,
  effortFor,
  disabledModels,
  AUTO,
  type ChatMessage,
  type ChatPart,
} from './chat';
import { imageDataUrl, analyzeVideo, requestedWindow, VIDEO_WINDOW } from './vision';
import { transcribe, transcriberName } from './transcribe';
import { readLink, linkCapabilities, openLoginWindow, resetToolCache } from './linkfetch';
import { findLinks, stripLinks, linkSummary, platformOf, PLATFORM_NAMES, type LinkInfo, type LinkPlatform } from '../shared/links';
import {
  parseReply,
  storyboardSchema,
  systemPrompt,
  metricsSummary,
  RATIOS,
  MAX_SHOTS,
  type Brief,
  type Capability,
  type DirectorIntent,
  type ShotRatio,
  type Storyboard,
  type StyleProfile,
} from '../shared/director';
import { BUILTIN_SKILLS, SKILL_CATEGORIES, type Skill } from '../shared/skills';
import type { User } from '../shared/types';

const PER_MINUTE = Math.max(1, Number(process.env.DIRECTOR_PER_MINUTE) || 6);
const PER_DAY = Math.max(1, Number(process.env.DIRECTOR_PER_DAY) || 200);
const LINKS_PER_HOUR = Math.max(1, Number(process.env.LINKS_PER_HOUR) || 30);
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export interface Attachment {
  assetId: string;
  kind: 'image' | 'video';
  name: string;
  width: number;
  height: number;
  duration: number;
  // Set when Zomio read this from a link the user pasted (抖音 / 小红书 / local path …).
  link?: LinkInfo;
}
/** Links in a user message that still need reading (none once a link-read attachment exists). */
function pendingLinks(m: { content: string; attachments: Attachment[] }) {
  if (m.attachments.some((a) => a.link) || m.attachments.some((a) => a.kind === 'video')) return [];
  return findLinks(m.content, 1);
}
interface ConvRow {
  id: string;
  user_id: string;
  title: string;
  model: string;
  skill_id: string | null;
  style_card_id: string | null;
  brief: Brief;
  created_at: string;
  updated_at: string;
}
interface MsgRow {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning: string;
  attachments: Attachment[];
  intent: DirectorIntent | null;
  model: string | null;
  storyboard: Storyboard | null;
  style_card_id: string | null;
  shot_tasks: Record<string, string>;
  status: 'done' | 'streaming' | 'partial' | 'error' | 'stopped';
  error: string | null;
  usage: unknown;
  created_at: string;
}
interface SkillRow {
  id: string;
  user_id: string;
  author: string;
  title: string;
  category: string;
  kind: string;
  summary: string;
  instructions: string;
  cover_asset_id: string | null;
  preferred_model: string | null;
  default_duration: number | null;
  default_ratio: string | null;
  published: boolean;
  hidden: boolean;
  updated_at: string;
}

// In-flight generations, keyed by conversation. globalThis survives dev module reloads.
const g = globalThis as typeof globalThis & { zomioDirectorRuns?: Map<string, AbortController> };
const runs = () => (g.zomioDirectorRuns ??= new Map());

const briefSchema = z
  .object({
    topic: z.string().trim().max(200).optional(),
    audience: z.string().trim().max(100).optional(),
    duration: z.number().int().min(1).max(600).optional(),
    ratio: z.enum(RATIOS).optional(),
    tone: z.string().trim().max(100).optional(),
  })
  .strict();
const convPatch = z
  .object({
    title: z.string().trim().min(1).max(60).optional(),
    model: z.string().trim().min(1).max(120).optional(),
    skillId: z.string().max(80).nullable().optional(),
    styleCardId: z.string().uuid().nullable().optional(),
    brief: briefSchema.optional(),
  })
  .strict();
const sendSchema = z
  .object({
    content: z.string().max(8000).default(''),
    attachments: z.array(z.string().uuid()).max(7).default([]),
    intent: z.enum(['polish', 'image', 'video', 'chat']).optional(),
    model: z.string().trim().min(1).max(120).optional(),
    regenerate: z.boolean().default(false),
  })
  .strict();
const skillSchema = z
  .object({
    title: z.string().trim().min(1, '请填写技能名称').max(30, '名称最多 30 字'),
    category: z.enum(SKILL_CATEGORIES, { error: '请选择技能分类' }),
    kind: z.enum(['video', 'image'], { error: '类型只能是视频或图片' }).default('video'),
    summary: z.string().trim().min(1, '请填写一句话简介').max(80, '简介最多 80 字'),
    instructions: z
      .string()
      .trim()
      .min(20, '技能正文至少 20 字：写清楚这个风格怎么拍')
      .max(4000, '技能正文最多 4000 字'),
    coverAssetId: z.string().uuid().nullable().default(null),
    preferredModel: z.string().trim().max(120).nullable().default(null),
    defaultDuration: z.number().int().min(4).max(600).nullable().default(null),
    defaultRatio: z.enum(RATIOS).nullable().default(null),
    published: z.boolean().default(false),
  })
  .strict();

/** Seedance limits the scripts must respect, from the configured video model. */
function capability(): Capability | undefined {
  const c = currentCapabilities().find((x) => x.input === 'text');
  if (!c) return undefined;
  return {
    model: c.modelId,
    durations: [c.durations[0], c.durations[c.durations.length - 1]],
    resolutions: c.resolutions.filter((r) => r !== 'auto'),
    referenceImages: c.referenceImages ?? 0,
  };
}
const ratioOf = (brief: Brief): ShotRatio | undefined =>
  RATIOS.includes(brief.ratio as ShotRatio) ? (brief.ratio as ShotRatio) : undefined;

async function conversation(uid: string, cid: string) {
  const [c] = await (
    await db()
  ).query<ConvRow>('SELECT * FROM conversations WHERE id=$1 AND user_id=$2', [cid, uid]);
  need(c, 404, '对话不存在');
  return c;
}
async function messages(cid: string) {
  const d = await db();
  const rows = await d.query<MsgRow>(
    'SELECT * FROM messages WHERE conversation_id=$1 ORDER BY created_at, id',
    [cid],
  );
  // A reply marked streaming with no live run was cut off (server restart): show it as partial.
  for (const m of rows)
    if (m.status === 'streaming' && !runs().has(cid)) {
      m.status = 'partial';
      await d.query("UPDATE messages SET status='partial' WHERE id=$1 AND status='streaming'", [
        m.id,
      ]);
    }
  // Replies saved before the parser learned to read them (e.g. > 20 shots, comments in the
  // JSON) are re-read once with the current rules, so old conversations recover by themselves.
  for (const m of rows)
    if (m.role === 'assistant' && !m.storyboard && m.error?.startsWith('分镜格式没能解析') && m.content) {
      const [c] = await d.query<{ brief: Brief }>('SELECT brief FROM conversations WHERE id=$1', [cid]);
      const parsed = parseReply(m.content, capability(), ratioOf(c?.brief ?? {}));
      if (!parsed.storyboard) continue;
      m.storyboard = parsed.storyboard;
      m.error = parsed.trimmed
        ? `分镜超过 ${MAX_SHOTS} 镜，后面 ${parsed.trimmed} 镜没有放进右侧分镜表（正文里的表格仍完整）。`
        : null;
      await d.query('UPDATE messages SET storyboard=$2::jsonb,error=$3 WHERE id=$1', [
        m.id,
        JSON.stringify(m.storyboard),
        m.error,
      ]);
    }
  return rows.slice(-200);
}
const publicMessage = (m: MsgRow) => ({
  id: m.id,
  role: m.role,
  content: m.content,
  reasoning: m.reasoning,
  // The transcript can be long and is only for the model.
  attachments: m.attachments.map((a) =>
    a.link ? { ...a, link: { ...a.link, transcript: a.link.transcript ? '有' : undefined } } : a,
  ),
  intent: m.intent,
  model: m.model,
  storyboard: m.storyboard,
  styleCardId: m.style_card_id,
  shotTasks: m.shot_tasks,
  status: m.status,
  error: m.error,
  createdAt: m.created_at,
});
const publicConversation = (c: ConvRow) => ({
  id: c.id,
  title: c.title,
  model: c.model,
  skillId: c.skill_id,
  styleCardId: c.style_card_id,
  brief: c.brief,
  createdAt: c.created_at,
  updatedAt: c.updated_at,
});

// ---------- skills ----------
async function skillRow(uid: string, sid: string): Promise<SkillRow | null> {
  const b = BUILTIN_SKILLS.find((s) => s.id === sid);
  if (b)
    return {
      id: b.id,
      user_id: '',
      author: 'Zomio 官方',
      title: b.title,
      category: b.category,
      kind: b.kind,
      summary: b.summary,
      instructions: b.instructions || '',
      cover_asset_id: null,
      preferred_model: b.preferredModel ?? null,
      default_duration: b.defaultDuration ?? null,
      default_ratio: b.defaultRatio ?? null,
      published: true,
      hidden: false,
      updated_at: '',
    };
  if (!/^[0-9a-f-]{36}$/.test(sid)) return null;
  const [s] = await (
    await db()
  ).query<SkillRow>(
    'SELECT s.*,u.name AS author FROM skills s JOIN users u ON u.id=s.user_id WHERE s.id=$1 AND (s.user_id=$2 OR (s.published AND NOT s.hidden))',
    [sid, uid],
  );
  return s || null;
}
async function listSkills(u: User): Promise<Skill[]> {
  const d = await db();
  const rows = await d.query<SkillRow>(
    'SELECT s.*,u.name AS author FROM skills s JOIN users u ON u.id=s.user_id WHERE s.user_id=$1 OR (s.published AND NOT s.hidden) OR $2 ORDER BY s.updated_at DESC LIMIT 500',
    [u.id, u.role === 'admin'],
  );
  const uses = new Map(
    (await d.query<{ skill_id: string; uses: number }>('SELECT * FROM skill_uses')).map((r) => [
      r.skill_id,
      Number(r.uses),
    ]),
  );
  const favs = new Set(
    (
      await d.query<{ skill_id: string }>('SELECT skill_id FROM skill_favorites WHERE user_id=$1', [
        u.id,
      ])
    ).map((r) => r.skill_id),
  );
  const builtins: Skill[] = BUILTIN_SKILLS.map((b) => ({
    id: b.id,
    title: b.title,
    category: b.category,
    kind: b.kind,
    summary: b.summary,
    instructions: b.instructions,
    builtin: true,
    author: 'Zomio 官方',
    mine: false,
    published: true,
    coverAssetId: null,
    glyph: b.glyph,
    palette: b.palette,
    preferredModel: b.preferredModel ?? null,
    defaultDuration: b.defaultDuration ?? null,
    defaultRatio: b.defaultRatio ?? null,
    uses: uses.get(b.id) || 0,
    favorite: favs.has(b.id),
    updatedAt: '',
  }));
  const own: Skill[] = rows
    // Admins see hidden skills for moderation; others never see drafts or hidden ones.
    .filter((s) => s.user_id === u.id || (s.published && (!s.hidden || u.role === 'admin')))
    .map((s) => ({
      id: s.id,
      title: s.title,
      category: s.category as Skill['category'],
      kind: s.kind as Skill['kind'],
      summary: s.summary,
      ...(s.user_id === u.id ? { instructions: s.instructions } : {}),
      builtin: false,
      author: s.author,
      mine: s.user_id === u.id,
      published: s.published,
      hidden: s.hidden,
      coverAssetId: s.cover_asset_id,
      preferredModel: s.preferred_model,
      defaultDuration: s.default_duration,
      defaultRatio: s.default_ratio,
      uses: uses.get(s.id) || 0,
      favorite: favs.has(s.id),
      updatedAt: s.updated_at,
    }));
  return [...builtins, ...own];
}
async function bumpUse(sid: string) {
  await (
    await db()
  ).query(
    'INSERT INTO skill_uses(skill_id,uses) VALUES($1,1) ON CONFLICT(skill_id) DO UPDATE SET uses=skill_uses.uses+1',
    [sid],
  );
}
async function checkCover(uid: string, aid: string | null) {
  if (!aid) return;
  const a = await ownedAsset(uid, aid);
  need(a.kind === 'image', 400, '封面只能用图片');
}

// ---------- limits ----------
async function guard(u: User) {
  const d = await db();
  const [p] = await d.query<{ value: boolean }>(
    "SELECT value FROM settings WHERE key='director_paused'",
  );
  need(!p?.value, 503, '管理员已暂停 AI 编导');
  const [m] = await d.query<{ n: string }>(
    'SELECT count(*) AS n FROM chat_usage WHERE user_id=$1 AND created_at>$2',
    [u.id, new Date(Date.now() - 60_000).toISOString()],
  );
  need(Number(m.n) < PER_MINUTE, 429, `每分钟最多 ${PER_MINUTE} 次，请稍等再发`);
  const [day] = await d.query<{ n: string }>(
    'SELECT count(*) AS n FROM chat_usage WHERE user_id=$1 AND created_at>$2',
    [u.id, new Date(Date.now() - 86_400_000).toISOString()],
  );
  need(Number(day.n) < PER_DAY, 429, `今天已用 ${PER_DAY} 次，明天再来，或请管理员调高上限`);
}
/** Link reading drives a real browser and downloads; keep it to a sane pace per person. */
async function linkGuard(u: User) {
  const [n] = await (
    await db()
  ).query<{ n: string }>('SELECT count(*) AS n FROM link_imports WHERE user_id=$1 AND created_at>$2', [
    u.id,
    new Date(Date.now() - 3_600_000).toISOString(),
  ]);
  need(Number(n.n) < LINKS_PER_HOUR, 429, `每小时最多读取 ${LINKS_PER_HOUR} 个新链接，请稍后再试`);
}
// ---------- one streamed turn ----------
type Emit = (event: Record<string, unknown>) => void;

async function upstreamMessages(
  uid: string,
  history: MsgRow[],
  current: MsgRow,
  system: string,
  emit: Emit,
  signal: AbortSignal,
): Promise<{
  messages: ChatMessage[];
  metrics?: import('../shared/director').VideoMetrics;
  videoId?: string;
}> {
  // Older turns: text only, newest first until ~24k characters. Only the latest storyboard is
  // replayed (as JSON) so "change shot 3" edits the current version, not an old one.
  const latestBoard = [...history].reverse().find((m) => m.storyboard)?.id;
  const past: ChatMessage[] = [];
  let budget = 24_000;
  for (const m of [...history].reverse()) {
    if (m.status === 'error' || (m.role === 'assistant' && !m.content && !m.storyboard)) continue;
    let text = m.content;
    if (m.role === 'user' && m.attachments.length)
      text += `\n（这一轮附带了 ${m.attachments.map((a) => (a.kind === 'video' ? '视频' : '图片') + '「' + a.name + '」').join('、')}）`;
    if (m.role === 'assistant') {
      text = text.replace(/```(storyboard|style)\s*\n[\s\S]*?```/gi, '').trim();
      if (m.id === latestBoard && m.storyboard)
        text +=
          '\n\n当前版本的分镜（用户可能手动改过）：\n```storyboard\n' +
          JSON.stringify(m.storyboard) +
          '\n```';
    }
    if (!text.trim()) continue;
    budget -= text.length;
    if (budget < 0) break;
    past.unshift({ role: m.role, content: text });
  }
  // Providers expect alternating roles starting with user.
  while (past.length && past[0].role !== 'user') past.shift();
  const fromLink = current.attachments.find((a) => a.link)?.link;
  const said = fromLink
    ? stripLinks(current.content, [fromLink.url, ...findLinks(current.content, 3)])
    : current.content.trim();
  const parts: ChatPart[] = [
    {
      type: 'text',
      text:
        (said || '（用户没有写文字，请根据附件完成本轮任务）') +
        (fromLink
          ? `\n\n（用户贴的${PLATFORM_NAMES[fromLink.platform]}${fromLink.platform === 'local' ? '文件' : '链接'}已由系统读取，内容见下方。不要再说打不开链接。）`
          : ''),
    },
  ];
  // Page text for image notes (video notes get it next to the frames).
  if (fromLink && !current.attachments.some((a) => a.kind === 'video'))
    parts.push({ type: 'text', text: '链接信息：\n' + linkSummary(fromLink) });
  let metrics;
  let videoId: string | undefined;
  let n = 0;
  for (const att of current.attachments) {
    const a = await ownedAsset(uid, att.assetId).catch(() => null);
    if (!a) continue;
    if (a.kind === 'image') {
      n++;
      parts.push({ type: 'text', text: `图${n}：${a.name}` });
      parts.push({ type: 'image_url', image_url: { url: await imageDataUrl(a as AssetRow) } });
    } else if (a.kind === 'video') {
      const limit = requestedWindow(current.content);
      const span = Math.min(a.duration || VIDEO_WINDOW, limit || VIDEO_WINDOW);
      emit({
        type: 'status',
        text: `正在逐帧扫描参考视频（${span < (a.duration || 0) - 0.5 ? '前 ' + Math.round(span) + ' 秒' : '全片 ' + Math.round(span) + ' 秒'}）：找剪辑点和闪帧、按镜头排联系表…`,
      });
      const r = await analyzeVideo(a as AssetRow, signal, limit);
      metrics = r.metrics;
      videoId = a.id;
      let transcript = att.link?.transcript || null;
      if (!transcript && a.has_audio && (await transcriberName())) {
        emit({ type: 'status', text: '正在转写视频里的口播 / 歌词…' });
        transcript = await transcribe(a as AssetRow, r.metrics.analyzed, signal);
      }
      parts.push({
        type: 'text',
        text:
          (att.link ? linkSummary(att.link) + '\n\n' : '') +
          `参考视频「${a.name}」：\n${metricsSummary(r.metrics, { transcript: !!transcript })}\n\n${r.summary}` +
          (transcript ? `\n\n口播 / 歌词转写（[秒] 文本）：\n${transcript}` : '') +
          `\n\n下面是 ${r.frames.length} 张联系表，按时间顺序，每张 ${r.perSheet} 格，从左到右、从上到下读；每格左上角印着帧号和时间（时:分:秒.毫秒）。同一镜头的连续几格是它的开头 / 中间 / 结尾，用来判断运镜。`,
      });
      r.frames.forEach((url, i) => {
        const s = r.sheets[i];
        parts.push({
          type: 'text',
          text: `联系表 ${i + 1}（F${s.first}–F${s.last}，${s.start.toFixed(2)}–${s.end.toFixed(2)} 秒）`,
        });
        parts.push({ type: 'image_url', image_url: { url } });
      });
    }
  }
  return {
    messages: [{ role: 'system', content: system }, ...past, { role: 'user', content: parts }],
    metrics,
    videoId,
  };
}

function runTurn(o: {
  user: User;
  conv: ConvRow;
  history: MsgRow[];
  userMsg: MsgRow;
  assistant: MsgRow;
  model: string;
  intent: DirectorIntent;
}): Response {
  const { user: u, conv, history, userMsg, model } = o;
  let intent = o.intent;
  const assistantId = o.assistant.id;
  const controller = new AbortController();
  runs().set(conv.id, controller);
  const encoder = new TextEncoder();
  let out: ReadableStreamDefaultController<Uint8Array> | null = null;
  const emit: Emit = (e) => {
    try {
      out?.enqueue(encoder.encode(JSON.stringify(e) + '\n'));
    } catch {
      out = null; // client went away; keep generating so the reply is saved
    }
  };
  const work = async () => {
    const d = await db();
    emit({ type: 'start', user: publicMessage(userMsg), assistant: publicMessage(o.assistant) });
    let content = '';
    let reasoning = '';
    let lastFlush = Date.now();
    const usageId = id();
    await d.query('INSERT INTO chat_usage(id,user_id,model,created_at) VALUES($1,$2,$3,$4)', [
      usageId,
      u.id,
      model,
      now(),
    ]);
    try {
      const links = pendingLinks(userMsg);
      if (links.length) {
        const link = links[0];
        const where = PLATFORM_NAMES[platformOf(link)];
        emit({ type: 'status', text: `正在读取${where}${platformOf(link) === 'local' ? '' : '链接'}…` });
        let lastSay = 0;
        const r = await readLink(
          u.id,
          link,
          (text) => {
            // Download progress fires often; the page only needs about one update a second.
            if (Date.now() - lastSay < 700 && /已下载/.test(text)) return;
            lastSay = Date.now();
            emit({ type: 'status', text });
          },
          controller.signal,
        );
        const add = [...(r.video ? [r.video] : []), ...r.images].map(
          (a): Attachment => ({
            assetId: a.id,
            kind: a.kind as 'image' | 'video',
            name: a.name,
            width: a.width,
            height: a.height,
            duration: a.duration,
            link: r.info,
          }),
        );
        userMsg.attachments = [...userMsg.attachments, ...add].slice(0, 7);
        const newIntent: DirectorIntent = r.video ? 'video' : 'image';
        if (userMsg.intent !== newIntent && (userMsg.intent === 'video' || userMsg.intent === 'image')) {
          userMsg.intent = newIntent;
          intent = newIntent;
          await d.query('UPDATE messages SET intent=$2 WHERE id=$1', [assistantId, newIntent]);
        }
        await d.query('UPDATE messages SET attachments=$2::jsonb,intent=$3 WHERE id=$1', [
          userMsg.id,
          JSON.stringify(userMsg.attachments),
          userMsg.intent,
        ]);
        emit({ type: 'attachments', message: publicMessage(userMsg) });
        await audit(u.id, 'director.link', { platform: r.info.platform, method: r.info.method });
      }
      const cap = capability();
      const skill = conv.skill_id ? await skillRow(u.id, conv.skill_id) : null;
      const [card] = conv.style_card_id
        ? await d.query<{ style: StyleProfile }>(
            'SELECT style FROM style_cards WHERE id=$1 AND user_id=$2',
            [conv.style_card_id, u.id],
          )
        : [];
      const system = systemPrompt({
        intent,
        cap,
        brief: conv.brief,
        skill: skill ? { title: skill.title, instructions: skill.instructions } : null,
        style: card?.style ?? null,
        imageCount: userMsg.attachments.filter((a) => a.kind === 'image').length,
      });
      const up = await upstreamMessages(u.id, history, userMsg, system, emit, controller.signal);
      emit({ type: 'status', text: '' });
      // Some gateway upstreams drop big multi-image requests (gpt-6.1-sol with 8+ frames gives
      // 502 upstream_connect_failed, 2026-11-11) while others take them. Before any text has
      // arrived, retry once or twice on another vision model instead of failing the turn.
      const images = up.messages.reduce(
        (n, x) => n + (Array.isArray(x.content) ? x.content.filter((p) => p.type === 'image_url').length : 0),
        0,
      );
      const needsVision = userMsg.attachments.length > 0;
      const tried = [model];
      const result = await (async function attempt(m: string): ReturnType<typeof streamChat> {
        try {
          return await streamOnce(m);
        } catch (e) {
          const transport =
            e instanceof HttpError && /upstream_connect_failed|upstream transport|连不上 Zomio 网关|HTTP 50[234]|HTTP 0/.test(e.message);
          if (!transport || content || reasoning || controller.signal.aborted || tried.length >= 3) throw e;
          const next = (await listChatModels().catch(() => []))
            .filter((x) => !x.disabled && (!needsVision || x.vision) && !tried.includes(x.id))
            .sort((x, y) => Number(y.pinned) - Number(x.pinned))[0];
          if (!next) throw e;
          tried.push(next.id);
          emit({ type: 'status', text: `「${m}」这次连不上，改用「${next.id}」…` });
          await d.query('UPDATE messages SET model=$2 WHERE id=$1', [assistantId, next.id]);
          await d.query('UPDATE chat_usage SET model=$2 WHERE id=$1', [usageId, next.id]);
          return attempt(next.id);
        }
      })(model);
      if (tried.length > 1) emit({ type: 'status', text: '' });
      async function streamOnce(m: string) {
        return streamChat(
        m,
        up.messages,
        (delta) => {
          if (delta.reasoning) reasoning += delta.reasoning;
          if (delta.content) content += delta.content;
          emit({ type: 'delta', ...delta });
          if (Date.now() - lastFlush > 1500) {
            lastFlush = Date.now();
            void d
              .query('UPDATE messages SET content=$2,reasoning=$3 WHERE id=$1', [
                assistantId,
                content,
                reasoning,
              ])
              .catch(() => {});
          }
        },
        controller.signal,
        16000,
        effortFor(m, images >= 2),
      );
      }
      const usedModel = tried[tried.length - 1];
      const parsed = parseReply(content, cap, ratioOf(conv.brief));
      let styleCardId: string | null = null;
      if (parsed.style && intent === 'video') {
        styleCardId = id();
        await d.query(
          'INSERT INTO style_cards(id,user_id,name,source_asset_id,metrics,style,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7)',
          [
            styleCardId,
            u.id,
            parsed.style.name,
            up.videoId || null,
            JSON.stringify(up.metrics || {}),
            JSON.stringify(parsed.style),
            now(),
          ],
        );
      }
      const truncated = result.finish === 'length';
      const error = truncated
        ? '回复超过长度上限被截断了。\n怎么改：点「重新生成」，或让它「分两次写，先写前 3 镜」。'
        : !parsed.storyboard && /```storyboard/i.test(content)
          ? `分镜格式没能解析：${parsed.boardError || '格式不对'}。\n怎么改：点「重新生成」，或回复「重新输出完整的 storyboard JSON」，或换一个模型。`
          : parsed.trimmed
            ? `分镜超过 ${MAX_SHOTS} 镜，后面 ${parsed.trimmed} 镜没有放进右侧分镜表（正文里的表格仍完整）。\n怎么改：回复「把第 ${MAX_SHOTS + 1} 镜之后的部分单独再出一版」。`
            : null;
      await d.query(
        'UPDATE messages SET content=$2,reasoning=$3,storyboard=$4::jsonb,style_card_id=$5,status=$6,error=$7,usage=$8::jsonb WHERE id=$1',
        [
          assistantId,
          content,
          reasoning,
          parsed.storyboard ? JSON.stringify(parsed.storyboard) : null,
          styleCardId,
          truncated ? 'partial' : 'done',
          error,
          JSON.stringify(result.usage),
        ],
      );
      await d.query('UPDATE chat_usage SET prompt_tokens=$2,completion_tokens=$3 WHERE id=$1', [
        usageId,
        result.usage?.prompt || 0,
        result.usage?.completion || 0,
      ]);
      await audit(u.id, 'director.reply', {
        conversationId: conv.id,
        model: usedModel,
        intent,
        usage: result.usage,
      });
      const [m] = await d.query<MsgRow>('SELECT * FROM messages WHERE id=$1', [assistantId]);
      emit({ type: 'done', message: publicMessage(m) });
    } catch (e) {
      const stopped = controller.signal.aborted;
      const message = stopped
        ? null
        : e instanceof HttpError
          ? e.message
          : '生成失败：' + ((e as Error).message || '未知错误').slice(0, 200);
      if (!stopped)
        console.error('director turn failed', { code: (e as { code?: string }).code || 'ERR' });
      await d.query('UPDATE messages SET content=$2,reasoning=$3,status=$4,error=$5 WHERE id=$1', [
        assistantId,
        content,
        reasoning,
        stopped ? 'stopped' : content ? 'partial' : 'error',
        message,
      ]);
      const [m] = await d.query<MsgRow>('SELECT * FROM messages WHERE id=$1', [assistantId]);
      emit({
        type: stopped ? 'done' : 'error',
        message: m ? publicMessage(m) : null,
        error: message,
      });
    } finally {
      if (runs().get(conv.id) === controller) runs().delete(conv.id);
      await d
        .query('UPDATE conversations SET updated_at=$2 WHERE id=$1', [conv.id, now()])
        .catch(() => {});
      try {
        out?.close();
      } catch {}
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      out = c;
      void work();
    },
    cancel() {
      out = null;
    },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    },
  });
}
// ---------- routes ----------
async function body(req: Request) {
  const text = await req.text();
  need(text.length <= 200_000, 413, '请求内容过大');
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, '请求格式不正确');
  }
}
const uuid = (v: string | undefined) => z.string().uuid('编号不正确').parse(v);

/** Handles /api/director/*. Returns null when the route is not a director route. */
export async function handleDirector(
  req: Request,
  u: User,
  parts: string[],
): Promise<Response | null> {
  if (parts[0] !== 'director') return null;
  const d = await db();
  const method = req.method;
  const [, a, b, c, e] = parts;

  if (a === 'models' && method === 'GET') {
    const [p] = await d.query<{ value: boolean }>(
      "SELECT value FROM settings WHERE key='director_paused'",
    );
    let models: Awaited<ReturnType<typeof listChatModels>> = [];
    let error: string | null = null;
    try {
      models = await listChatModels(new URL(req.url).searchParams.has('refresh'));
    } catch (x) {
      error = (x as Error).message;
    }
    return json({
      models,
      auto: AUTO,
      paused: !!p?.value,
      error,
      limits: { perMinute: PER_MINUTE, perDay: PER_DAY },
    });
  }

  // Link reading: what this computer can do, and the login window for each platform.
  if (a === 'links' && !b && method === 'GET') {
    if (new URL(req.url).searchParams.has('refresh')) resetToolCache();
    return json({ ...(await linkCapabilities()), transcriber: await transcriberName() });
  }
  if (a === 'links' && b === 'login' && method === 'POST') {
    const p = z
      .object({ platform: z.enum(['douyin', 'xiaohongshu', 'kuaishou', 'bilibili', 'tiktok', 'youtube', 'weibo']) })
      .strict()
      .parse(await body(req));
    openLoginWindow(p.platform as LinkPlatform);
    await audit(u.id, 'director.link_login', { platform: p.platform });
    return json({ ok: true });
  }

  // Conversations
  if (a === 'conversations' && !b && method === 'GET') {
    const rows = await d.query<ConvRow & { board: string | null; n: string }>(
      `SELECT c.*,
         (SELECT m.storyboard->>'title' FROM messages m WHERE m.conversation_id=c.id AND m.storyboard IS NOT NULL ORDER BY m.created_at DESC LIMIT 1) AS board,
         (SELECT count(*) FROM messages m WHERE m.conversation_id=c.id) AS n
       FROM conversations c WHERE c.user_id=$1 ORDER BY c.updated_at DESC LIMIT 100`,
      [u.id],
    );
    return json({
      conversations: rows.map((r) => ({
        ...publicConversation(r),
        storyboardTitle: r.board,
        messageCount: Number(r.n),
      })),
    });
  }
  if (a === 'conversations' && !b && method === 'POST') {
    const p = convPatch.parse(await body(req));
    if (p.skillId) need(await skillRow(u.id, p.skillId), 404, '技能不存在或未发布');
    const cid = id();
    const t = now();
    await d.query(
      'INSERT INTO conversations(id,user_id,title,model,skill_id,style_card_id,brief,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$8)',
      [
        cid,
        u.id,
        p.title || '新对话',
        p.model || 'auto',
        p.skillId || null,
        p.styleCardId || null,
        JSON.stringify(p.brief || {}),
        t,
      ],
    );
    if (p.skillId) await bumpUse(p.skillId);
    return json({ conversation: publicConversation(await conversation(u.id, cid)) }, 201);
  }
  if (a === 'conversations' && b && !c) {
    const conv = await conversation(u.id, uuid(b));
    if (method === 'GET')
      return json({
        conversation: publicConversation(conv),
        messages: (await messages(conv.id)).map(publicMessage),
        running: runs().has(conv.id),
      });
    if (method === 'PATCH') {
      const p = convPatch.parse(await body(req));
      if (p.skillId) need(await skillRow(u.id, p.skillId), 404, '技能不存在或未发布');
      if (p.styleCardId)
        need(
          (
            await d.query('SELECT id FROM style_cards WHERE id=$1 AND user_id=$2', [
              p.styleCardId,
              u.id,
            ])
          ).length,
          404,
          '风格卡不存在',
        );
      await d.query(
        'UPDATE conversations SET title=$3,model=$4,skill_id=$5,style_card_id=$6,brief=$7::jsonb,updated_at=$8 WHERE id=$1 AND user_id=$2',
        [
          conv.id,
          u.id,
          p.title ?? conv.title,
          p.model ?? conv.model,
          p.skillId === undefined ? conv.skill_id : p.skillId,
          p.styleCardId === undefined ? conv.style_card_id : p.styleCardId,
          JSON.stringify(p.brief ?? conv.brief),
          now(),
        ],
      );
      if (p.skillId && p.skillId !== conv.skill_id) await bumpUse(p.skillId);
      return json({ conversation: publicConversation(await conversation(u.id, conv.id)) });
    }
    if (method === 'DELETE') {
      runs().get(conv.id)?.abort();
      await d.query('DELETE FROM conversations WHERE id=$1 AND user_id=$2', [conv.id, u.id]);
      return json({ ok: true });
    }
  }
  if (a === 'conversations' && b && c === 'stop' && method === 'POST') {
    const conv = await conversation(u.id, uuid(b));
    runs().get(conv.id)?.abort();
    return json({ ok: true });
  }
  if (a === 'conversations' && b && c === 'messages' && !e && method === 'POST') {
    const conv = await conversation(u.id, uuid(b));
    const p = sendSchema.parse(await body(req));
    need(!runs().has(conv.id), 409, '这个对话正在生成回复，等它结束或先点「停止」');
    await guard(u);
    let history = await messages(conv.id);
    let userMsg: MsgRow;
    if (p.regenerate) {
      // Drop the trailing assistant reply (if any) and answer the last user message again.
      const last = history[history.length - 1];
      if (last?.role === 'assistant') {
        await d.query('DELETE FROM messages WHERE id=$1', [last.id]);
        history = history.slice(0, -1);
      }
      const prev = history[history.length - 1];
      need(prev?.role === 'user', 400, '没有可以重新生成的消息');
      userMsg = prev;
      history = history.slice(0, -1);
    } else {
      need(p.content.trim() || p.attachments.length, 400, '写点什么，或附一张图 / 一段视频');
      const atts: Attachment[] = [];
      for (const aid of [...new Set(p.attachments)]) {
        const asset = await ownedAsset(u.id, aid);
        need(asset.kind === 'image' || asset.kind === 'video', 400, '只能附图片或视频');
        atts.push({
          assetId: asset.id,
          kind: asset.kind as 'image' | 'video',
          name: asset.name,
          width: asset.width,
          height: asset.height,
          duration: asset.duration,
        });
      }
      need(atts.filter((x) => x.kind === 'image').length <= 6, 400, '一次最多附 6 张图片');
      need(atts.filter((x) => x.kind === 'video').length <= 1, 400, '一次只能附 1 段参考视频');
      // A pasted link (抖音 / 小红书 / 本机路径 …) counts as a reference video until it is read;
      // if it turns out to be an image note the turn switches to 看图写脚本.
      const hasLink = pendingLinks({ content: p.content, attachments: atts }).length > 0;
      if (hasLink) await linkGuard(u);
      const intent: DirectorIntent = atts.some((x) => x.kind === 'video') || hasLink
        ? 'video'
        : atts.length
          ? 'image'
          : (p.intent ?? (history.some((m) => m.storyboard) ? 'chat' : 'polish'));
      userMsg = {
        id: id(),
        conversation_id: conv.id,
        role: 'user',
        content: p.content.trim(),
        reasoning: '',
        attachments: atts,
        intent: !atts.length && !hasLink && (intent === 'image' || intent === 'video') ? 'polish' : intent,
        model: null,
        storyboard: null,
        style_card_id: null,
        shot_tasks: {},
        status: 'done',
        error: null,
        usage: null,
        created_at: now(),
      };
      await d.query(
        'INSERT INTO messages(id,conversation_id,role,content,attachments,intent,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7)',
        [
          userMsg.id,
          conv.id,
          'user',
          userMsg.content,
          JSON.stringify(atts),
          userMsg.intent,
          userMsg.created_at,
        ],
      );
      if (conv.title === '新对话') {
        const title =
          (hasLink ? stripLinks(userMsg.content, findLinks(userMsg.content, 3)) : userMsg.content)
            .replace(/\s+/g, ' ')
            .slice(0, 20) ||
          (hasLink ? '拆解' + PLATFORM_NAMES[platformOf(findLinks(userMsg.content, 1)[0])] + '视频' : '') ||
          (intent === 'video' ? '拆解视频风格' : intent === 'image' ? '看图写脚本' : '新对话');
        await d.query('UPDATE conversations SET title=$2 WHERE id=$1', [conv.id, title]);
        conv.title = title;
      }
    }
    const intent = (userMsg.intent || 'polish') as DirectorIntent;
    const choice = p.model ?? conv.model;
    const model = await pickModel(
      choice,
      intent === 'polish' ? 'polish' : 'script',
      userMsg.attachments.length > 0 || pendingLinks(userMsg).length > 0,
    );
    if (p.model && p.model !== conv.model)
      await d.query('UPDATE conversations SET model=$2 WHERE id=$1', [conv.id, p.model]);
    const assistant: MsgRow = {
      ...userMsg,
      id: id(),
      role: 'assistant',
      content: '',
      attachments: [],
      model: model.id,
      status: 'streaming',
      // Strictly after the user message, even within the same millisecond.
      created_at: new Date(Math.max(Date.now(), Date.parse(userMsg.created_at) + 1)).toISOString(),
    };
    await d.query(
      "INSERT INTO messages(id,conversation_id,role,intent,model,status,created_at) VALUES($1,$2,'assistant',$3,$4,'streaming',$5)",
      [assistant.id, conv.id, intent, model.id, assistant.created_at],
    );
    return runTurn({ user: u, conv, history, userMsg, assistant, model: model.id, intent });
  }
  // Edit a storyboard by hand, or record which generation task belongs to which shot.
  if (a === 'conversations' && b && c === 'messages' && e && method === 'PATCH') {
    const conv = await conversation(u.id, uuid(b));
    const [m] = await d.query<MsgRow>(
      "SELECT * FROM messages WHERE id=$1 AND conversation_id=$2 AND role='assistant'",
      [uuid(e), conv.id],
    );
    need(m, 404, '消息不存在');
    const p = z
      .object({
        storyboard: z.unknown().optional(),
        shotTasks: z.record(z.string().regex(/^\d{1,2}$/), z.string().uuid()).optional(),
      })
      .strict()
      .parse(await body(req));
    let board = m.storyboard;
    let tasks = m.shot_tasks || {};
    if (p.storyboard !== undefined) {
      need(m.storyboard, 400, '这条回复没有分镜');
      const r = storyboardSchema(capability(), ratioOf(conv.brief)).safeParse(p.storyboard);
      need(r.success, 400, '分镜格式不正确：每镜至少要有 5 个字的提示词');
      // Task links follow the shot number; drop links for shots that no longer exist.
      if (r.data.shots.length !== board!.shots.length)
        tasks = Object.fromEntries(
          Object.entries(tasks).filter(([k]) => Number(k) <= r.data.shots.length),
        );
      board = r.data;
    }
    if (p.shotTasks) {
      for (const tid of Object.values(p.shotTasks))
        need(
          (await d.query('SELECT id FROM tasks WHERE id=$1 AND user_id=$2', [tid, u.id])).length,
          404,
          '生成任务不存在',
        );
      tasks = { ...tasks, ...p.shotTasks };
    }
    await d.query('UPDATE messages SET storyboard=$2::jsonb,shot_tasks=$3::jsonb WHERE id=$1', [
      m.id,
      board ? JSON.stringify(board) : null,
      JSON.stringify(tasks),
    ]);
    const [fresh] = await d.query<MsgRow>('SELECT * FROM messages WHERE id=$1', [m.id]);
    return json({ message: publicMessage(fresh) });
  }

  // Style cards
  if (a === 'styles' && !b && method === 'GET')
    return json({
      styles: await d.query(
        'SELECT id,name,source_asset_id AS "sourceAssetId",metrics,style,created_at AS "createdAt" FROM style_cards WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',
        [u.id],
      ),
    });
  if (a === 'styles' && b) {
    const sid = uuid(b);
    const [row] = await d.query<{ id: string; style: StyleProfile }>(
      'SELECT id,style FROM style_cards WHERE id=$1 AND user_id=$2',
      [sid, u.id],
    );
    need(row, 404, '风格卡不存在');
    if (method === 'PATCH') {
      const p = z
        .object({ name: z.string().trim().min(1).max(30) })
        .strict()
        .parse(await body(req));
      await d.query('UPDATE style_cards SET name=$2,style=$3::jsonb WHERE id=$1', [
        sid,
        p.name,
        JSON.stringify({ ...row.style, name: p.name }),
      ]);
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await d.query(
        'UPDATE conversations SET style_card_id=NULL WHERE style_card_id=$1 AND user_id=$2',
        [sid, u.id],
      );
      await d.query('DELETE FROM style_cards WHERE id=$1', [sid]);
      return json({ ok: true });
    }
  }

  // Skills
  if (a === 'skills' && !b && method === 'GET')
    return json({ skills: await listSkills(u), categories: SKILL_CATEGORIES });
  if (a === 'skills' && !b && method === 'POST') {
    const p = skillSchema.parse(await body(req));
    await checkCover(u.id, p.coverAssetId);
    const [count] = await d.query<{ n: string }>(
      'SELECT count(*) AS n FROM skills WHERE user_id=$1',
      [u.id],
    );
    need(Number(count.n) < 100, 400, '每人最多 100 个技能');
    const sid = id();
    const t = now();
    await d.query(
      'INSERT INTO skills(id,user_id,title,category,kind,summary,instructions,cover_asset_id,preferred_model,default_duration,default_ratio,published,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)',
      [
        sid,
        u.id,
        p.title,
        p.category,
        p.kind,
        p.summary,
        p.instructions,
        p.coverAssetId,
        p.preferredModel,
        p.defaultDuration,
        p.defaultRatio,
        p.published,
        t,
      ],
    );
    await audit(u.id, 'skill.create', { skillId: sid, published: p.published });
    return json({ skill: (await listSkills(u)).find((s) => s.id === sid) }, 201);
  }
  if (a === 'skills' && b && !c && (method === 'PUT' || method === 'DELETE')) {
    const sid = uuid(b);
    const [own] = await d.query<SkillRow>('SELECT * FROM skills WHERE id=$1 AND user_id=$2', [
      sid,
      u.id,
    ]);
    need(own, 404, '只能修改自己创建的技能');
    if (method === 'DELETE') {
      await d.query('DELETE FROM skills WHERE id=$1', [sid]);
      await d.query('DELETE FROM skill_favorites WHERE skill_id=$1', [sid]);
      await d.query('UPDATE conversations SET skill_id=NULL WHERE skill_id=$1', [sid]);
      await audit(u.id, 'skill.delete', { skillId: sid });
      return json({ ok: true });
    }
    const p = skillSchema.parse(await body(req));
    await checkCover(u.id, p.coverAssetId);
    await d.query(
      'UPDATE skills SET title=$2,category=$3,kind=$4,summary=$5,instructions=$6,cover_asset_id=$7,preferred_model=$8,default_duration=$9,default_ratio=$10,published=$11,updated_at=$12 WHERE id=$1',
      [
        sid,
        p.title,
        p.category,
        p.kind,
        p.summary,
        p.instructions,
        p.coverAssetId,
        p.preferredModel,
        p.defaultDuration,
        p.defaultRatio,
        p.published,
        now(),
      ],
    );
    return json({ skill: (await listSkills(u)).find((s) => s.id === sid) });
  }
  if (a === 'skills' && b && c === 'favorite' && method === 'POST') {
    need(await skillRow(u.id, b), 404, '技能不存在或未发布');
    const p = z
      .object({ on: z.boolean() })
      .strict()
      .parse(await body(req));
    if (p.on)
      await d.query(
        'INSERT INTO skill_favorites(user_id,skill_id,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [u.id, b, now()],
      );
    else await d.query('DELETE FROM skill_favorites WHERE user_id=$1 AND skill_id=$2', [u.id, b]);
    return json({ ok: true });
  }
  if (a === 'skills' && b && c === 'cover' && method === 'GET') {
    // Published covers are visible to every member; the asset itself stays private otherwise.
    const [row] = await d.query<AssetRow>(
      'SELECT a.* FROM skills s JOIN assets a ON a.id=s.cover_asset_id AND a.user_id=s.user_id WHERE s.id=$1 AND (s.user_id=$2 OR (s.published AND NOT s.hidden) OR $3)',
      [uuid(b), u.id, u.role === 'admin'],
    );
    need(row, 404, '没有封面');
    const bytes = Number(row.bytes);
    return new Response(await streamObject(row.object_key, 0, bytes - 1), {
      headers: {
        'Content-Type': row.mime,
        'Content-Length': String(bytes),
        'Cache-Control': 'private, max-age=3600',
      },
    });
  }
  if (a === 'skills' && b && c === 'moderate' && method === 'POST') {
    need(u.role === 'admin', 403, '需要管理员权限');
    const p = z
      .object({ hidden: z.boolean() })
      .strict()
      .parse(await body(req));
    const rows = await d.query('UPDATE skills SET hidden=$2 WHERE id=$1 RETURNING id', [
      uuid(b),
      p.hidden,
    ]);
    need(rows.length, 404, '技能不存在');
    await audit(u.id, 'skill.moderate', { skillId: b, hidden: p.hidden });
    return json({ ok: true });
  }

  // Admin controls
  if (a === 'admin') {
    need(u.role === 'admin', 403, '需要管理员权限');
    if (method === 'GET') {
      const [p] = await d.query<{ value: boolean }>(
        "SELECT value FROM settings WHERE key='director_paused'",
      );
      const usage = await d.query<{ model: string; n: string; tokens: string }>(
        'SELECT model,count(*) AS n,COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens FROM chat_usage WHERE created_at>$1 GROUP BY model ORDER BY n DESC',
        [new Date(Date.now() - 86_400_000).toISOString()],
      );
      return json({
        paused: !!p?.value,
        disabled: await disabledModels(),
        limits: { perMinute: PER_MINUTE, perDay: PER_DAY },
        usage: usage.map((r) => ({ model: r.model, calls: Number(r.n), tokens: Number(r.tokens) })),
      });
    }
    if (method === 'PATCH') {
      const p = z
        .object({
          paused: z.boolean().optional(),
          disabled: z.array(z.string().max(120)).max(500).optional(),
        })
        .strict()
        .parse(await body(req));
      if (p.paused !== undefined)
        await d.query("UPDATE settings SET value=$1::jsonb WHERE key='director_paused'", [
          JSON.stringify(p.paused),
        ]);
      if (p.disabled)
        await d.query("UPDATE settings SET value=$1::jsonb WHERE key='director_disabled_models'", [
          JSON.stringify([...new Set(p.disabled)]),
        ]);
      await audit(u.id, 'director.admin', p);
      return json({ ok: true });
    }
  }
  return null;
}
