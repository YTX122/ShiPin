'use client';
// AI 编导: chat with a chosen text model to turn ideas, images or a reference video into a
// storyboard; skills library below. History is stored per conversation on the server.
import { useState, useEffect, useRef, useCallback } from 'react';
import {
  ArrowUp,
  Square,
  Plus,
  ImagePlus,
  Video,
  FolderOpen,
  X,
  MessageSquarePlus,
  Trash2,
  Pencil,
  Search,
  Brain,
  LoaderCircle,
  RotateCcw,
  Clapperboard,
  Palette,
  Sparkles,
  Lightbulb,
  ScrollText,
  Link2,
  LogIn,
  CheckCircle2,
} from 'lucide-react';
import type { Asset, VideoTask, ProviderHealth, ProjectRecord } from '@/shared/types';
import {
  INTENTS,
  visibleText,
  writingBlock,
  styleSummary,
  totalSeconds,
  type Brief,
  type ChatModelInfo,
  type DirectorConversation,
  type DirectorIntent,
  type DirectorMessage,
  type StyleCard,
  type Storyboard,
} from '@/shared/director';
import type { Skill, SkillCategory } from '@/shared/skills';
import { findLinks, platformOf, PLATFORM_NAMES, type LinkPlatform } from '@/shared/links';
import { api, apiStream, mediaUrl } from './client';
import { Markdown, ModelPicker, BriefBar } from './DirectorParts';
import SkillLibrary, { SkillCover } from './SkillLibrary';
import StoryboardPanel from './StoryboardPanel';
import { TaskError } from './Studio';

interface Active {
  conversation: DirectorConversation;
  messages: DirectorMessage[];
  running: boolean;
}
interface LinkCaps {
  local: boolean;
  ytdlp: string | null;
  browser: string | null;
  transcriber: string | null;
  logins: Partial<Record<LinkPlatform, boolean>>;
  loginOpen: LinkPlatform | null;
  platforms: LinkPlatform[];
}
const LOGIN_ORDER: LinkPlatform[] = ['douyin', 'xiaohongshu', 'kuaishou', 'bilibili', 'tiktok', 'youtube', 'weibo'];
const EXAMPLES: Record<'polish' | 'image' | 'video', string[]> = {
  polish: [
    '一个女孩在雨夜的便利店门口等人',
    '摩托车清晨穿过山间云海',
    '给一款露营折叠椅拍 15 秒带货视频',
  ],
  image: ['根据这张图写一条 15 秒竖屏广告', '把图里的商品拍成高级感大片'],
  video: [
    '学这条视频的拍法，给我的咖啡店拍一条',
    '拆解这条视频用了哪些运镜和剪辑节奏',
    '粘贴抖音 / 小红书分享链接，一比一拆解运镜和特效',
  ],
};

export default function Director({
  userId,
  isAdmin,
  visible,
  assets,
  tasks,
  health,
  availableQuota,
  openRequest,
  onUpload,
  onRefresh,
  onSeed,
  onOpenProject,
  onConversations,
  notify,
}: {
  userId: string;
  isAdmin: boolean;
  visible: boolean;
  assets: Asset[];
  tasks: VideoTask[];
  health: ProviderHealth | null;
  availableQuota: number;
  openRequest: { id: string | null; nonce: number } | null;
  onUpload: (f: FileList | File[]) => Promise<Asset[]>;
  onRefresh: () => Promise<void>;
  onSeed: (prompt: string) => void;
  onOpenProject: (p: ProjectRecord) => void;
  onConversations: (list: DirectorConversation[]) => void;
  notify: (s: string) => void;
}) {
  const modelSlot = 'zomio-director-model:' + userId;
  // Remember the open conversation across reloads and tab switches: the server keeps the
  // messages, so all we need to restore is which one was open.
  const lastSlot = 'zomio-director-last:' + userId;
  const [models, setModels] = useState<ChatModelInfo[]>([]);
  const [auto, setAuto] = useState({ polish: 'deepseek-v4.1-flash', script: 'gpt-6.1-sol' });
  const [modelError, setModelError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [categories, setCategories] = useState<readonly SkillCategory[]>([]);
  const [styles, setStyles] = useState<StyleCard[]>([]);
  const [list, setList] = useState<DirectorConversation[]>([]);
  const [active, setActive] = useState<Active | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [text, setText] = useState('');
  // Attachments live in two places: the parent's asset list, and anything uploaded from this
  // page before the parent has refreshed. The second one is why thumbnails used to vanish.
  const [attached, setAttached] = useState<string[]>([]);
  const [fresh, setFresh] = useState<Record<string, Asset>>({});
  // Which mode the next message is in. Attachments override it, so it only applies without them.
  const [picked, setPicked] = useState<'polish' | 'image' | 'video' | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const [model, setModel] = useState('auto');
  const [pendingSkill, setPendingSkill] = useState<Skill | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [status, setStatus] = useState('');
  const [menu, setMenu] = useState(false);
  const [historyQ, setHistoryQ] = useState('');
  const [stylesOpen, setStylesOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [linkCaps, setLinkCaps] = useState<LinkCaps | null>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const activeId = useRef<string | null>(null);
  activeId.current = active?.conversation.id ?? null;

  const loadModels = useCallback(async () => {
    try {
      const r = await api<{
        models: ChatModelInfo[];
        auto: typeof auto;
        paused: boolean;
        error: string | null;
      }>('director/models');
      setModels(r.models);
      setAuto(r.auto);
      setPaused(r.paused);
      setModelError(r.error);
    } catch (e) {
      setModelError((e as Error).message);
    }
  }, []);
  const loadLinks = useCallback(async (refresh = false) => {
    try {
      setLinkCaps(await api<LinkCaps>('director/links' + (refresh ? '?refresh=1' : '')));
    } catch {}
  }, []);
  const loadSkills = useCallback(async () => {
    try {
      const r = await api<{ skills: Skill[]; categories: SkillCategory[] }>('director/skills');
      setSkills(r.skills);
      setCategories(r.categories);
    } catch (e) {
      notify((e as Error).message);
    }
  }, [notify]);
  const loadStyles = useCallback(async () => {
    try {
      setStyles((await api<{ styles: StyleCard[] }>('director/styles')).styles);
    } catch {}
  }, []);
  const loadList = useCallback(async () => {
    try {
      const r = await api<{ conversations: DirectorConversation[] }>('director/conversations');
      setList(r.conversations);
      onConversations(r.conversations);
    } catch (e) {
      notify((e as Error).message);
    }
  }, [notify, onConversations]);
  const open = useCallback(
    async (cid: string) => {
      try {
        const r = await api<Active>('director/conversations/' + cid);
        setActive(r);
        setModel(r.conversation.model);
        setPendingSkill(null);
        const boards = r.messages.filter((m) => m.storyboard);
        setFocus(boards[boards.length - 1]?.id ?? null);
        try {
          localStorage.setItem(lastSlot, cid);
        } catch {}
      } catch (e) {
        // A conversation deleted elsewhere must not trap the page on every reload.
        try {
          localStorage.removeItem(lastSlot);
        } catch {}
        notify((e as Error).message);
      }
    },
    [notify, lastSlot],
  );
  useEffect(() => {
    try {
      const saved = localStorage.getItem(modelSlot);
      if (saved) setModel(saved);
    } catch {}
    void loadModels();
    void loadLinks();
    void loadSkills();
    void loadStyles();
    void loadList();
    // Restore the conversation that was open when the page was last left, unless a sidebar
    // click already asked for a specific one (openRequest wins).
    try {
      const last = localStorage.getItem(lastSlot);
      if (last && !openRequest) void open(last);
    } catch {}
  }, []);
  useEffect(() => {
    if (!openRequest) return;
    if (openRequest.id) void open(openRequest.id);
    else newConversation();
  }, [openRequest?.nonce]);
  // While a login window is open, watch for it to close so the badge flips to "已登录".
  useEffect(() => {
    if (!linkCaps?.loginOpen || !visible) return;
    const t = setInterval(() => void loadLinks(), 3000);
    return () => clearInterval(t);
  }, [linkCaps?.loginOpen, visible]);
  async function login(p: LinkPlatform) {
    try {
      await api('director/links/login', { method: 'POST', body: JSON.stringify({ platform: p }) });
      notify(`已在这台电脑上打开${PLATFORM_NAMES[p]}登录窗口：扫码或输入手机号登录，登录完关掉窗口即可`);
      setLinkCaps((c) => (c ? { ...c, loginOpen: p } : c));
    } catch (e) {
      notify((e as Error).message);
    }
  }
  // Another tab, a reload, or leaving mid-reply: poll until the server finishes.
  useEffect(() => {
    if (!active?.running || streaming || !visible) return;
    const timer = setInterval(() => void open(active.conversation.id), 2500);
    return () => clearInterval(timer);
  }, [active?.running, active?.conversation.id, streaming, visible]);
  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 160)
      el.scrollTop = el.scrollHeight;
  }, [active?.messages]);
  // Draft the user is still typing (and attached assets) must survive a reload.
  const draftSlot = (id: string | null) => 'zomio-director-draft:' + userId + ':' + (id || 'new');
  useEffect(() => {
    try {
      const raw = localStorage.getItem(draftSlot(active?.conversation.id ?? null));
      if (!raw) {
        setText('');
        setAttached([]);
        return;
      }
      const d = JSON.parse(raw) as { text?: string; attached?: string[] };
      setText(typeof d.text === 'string' ? d.text : '');
      setAttached(Array.isArray(d.attached) ? d.attached : []);
    } catch {}
  }, [active?.conversation.id]);
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        const slot = draftSlot(active?.conversation.id ?? null);
        if (!text && !attached.length) localStorage.removeItem(slot);
        else localStorage.setItem(slot, JSON.stringify({ text, attached }));
      } catch {}
    }, 400);
    return () => clearTimeout(t);
  }, [text, attached, active?.conversation.id]);

  function newConversation() {
    seq.current++;
    setActive(null);
    setFocus(null);
    setText('');
    setAttached([]);
    setPicked(null);
    setStatus('');
    setStreaming(false);
    try {
      localStorage.removeItem(lastSlot);
    } catch {}
    try {
      setModel(localStorage.getItem(modelSlot) || 'auto');
    } catch {
      setModel('auto');
    }
  }
  async function patchConversation(
    patch: Partial<
      Pick<DirectorConversation, 'title' | 'model' | 'skillId' | 'styleCardId' | 'brief'>
    >,
  ) {
    if (!active) return;
    try {
      const r = await api<{ conversation: DirectorConversation }>(
        'director/conversations/' + active.conversation.id,
        {
          method: 'PATCH',
          body: JSON.stringify(patch),
        },
      );
      setActive((a) =>
        a && a.conversation.id === r.conversation.id ? { ...a, conversation: r.conversation } : a,
      );
      void loadList();
    } catch (e) {
      notify((e as Error).message);
    }
  }
  function chooseModel(id: string) {
    setModel(id);
    try {
      localStorage.setItem(modelSlot, id);
    } catch {}
    if (active) void patchConversation({ model: id });
  }
  function briefFromSkill(s: Skill, base: Brief = {}): Brief {
    return {
      ...base,
      ...(s.defaultDuration && !base.duration ? { duration: s.defaultDuration } : {}),
      ...(s.defaultRatio && !base.ratio ? { ratio: s.defaultRatio } : {}),
    };
  }
  async function applySkill(s: Skill) {
    const usable = s.preferredModel && models.some((m) => m.id === s.preferredModel && !m.disabled);
    if (usable && model === 'auto') setModel(s.preferredModel!);
    if (!active) {
      setPendingSkill(s);
      notify(`已选技能「${s.title}」，发送第一条消息时生效`);
      return;
    }
    if (active.conversation.skillId === s.id) return;
    await patchConversation({
      skillId: s.id,
      brief: briefFromSkill(s, active.conversation.brief),
      ...(usable && active.conversation.model === 'auto' ? { model: s.preferredModel! } : {}),
    });
    notify(`当前对话改用技能「${s.title}」`);
    void loadSkills();
  }
  async function ensureConversation(): Promise<DirectorConversation> {
    if (active) return active.conversation;
    const r = await api<{ conversation: DirectorConversation }>('director/conversations', {
      method: 'POST',
      body: JSON.stringify({
        model,
        ...(pendingSkill ? { skillId: pendingSkill.id, brief: briefFromSkill(pendingSkill) } : {}),
      }),
    });
    setActive({ conversation: r.conversation, messages: [], running: false });
    activeId.current = r.conversation.id;
    setPendingSkill(null);
    if (pendingSkill) void loadSkills();
    return r.conversation;
  }
  const attachedAssets = attached
    .map((id) => assets.find((a) => a.id === id) ?? fresh[id])
    .filter((a): a is Asset => !!a);
  const hasVideo = attachedAssets.some((a) => a.kind === 'video');
  const hasImage = attachedAssets.some((a) => a.kind === 'image');
  const pickable = Object.values(fresh).filter((a) => !assets.some((x) => x.id === a.id));
  const kindOf = (id: string) =>
    attachedAssets.find((a) => a.id === id)?.kind ?? fresh[id]?.kind ?? null;

  async function send(regenerate = false) {
    if (streaming) return;
    const content = text.trim();
    if (!regenerate && !content && !attachedAssets.length) return;
    if (!regenerate && pastedLink && hasVideo) {
      notify('这条消息已经附了视频，链接不会再读取；要拆链接里的视频，先移除附件');
    }
    const my = ++seq.current;
    setStreaming(true);
    setStatus('');
    let started = false;
    const tempId = 'temp-' + my;
    try {
      const conv = await ensureConversation();
      if (!regenerate) {
        const optimistic: DirectorMessage = {
          id: tempId,
          role: 'user',
          content,
          reasoning: '',
          attachments: attachedAssets.map((a) => ({
            assetId: a.id,
            kind: a.kind as 'image' | 'video',
            name: a.name,
            width: a.width,
            height: a.height,
            duration: a.duration,
          })),
          intent: null,
          model: null,
          storyboard: null,
          styleCardId: null,
          shotTasks: {},
          status: 'done',
          error: null,
          createdAt: new Date().toISOString(),
        };
        setActive((a) => (a ? { ...a, messages: [...a.messages, optimistic] } : a));
        setText('');
        setAttached([]);
        setPicked(null);
      } else
        setActive((a) =>
          a
            ? {
                ...a,
                messages:
                  a.messages[a.messages.length - 1]?.role === 'assistant'
                    ? a.messages.slice(0, -1)
                    : a.messages,
              }
            : a,
        );
      const live = () => seq.current === my && activeId.current === conv.id;
      await apiStream(
        `director/conversations/${conv.id}/messages`,
        regenerate
          ? { regenerate: true, model }
          : {
              content,
              attachments: attachedAssets.map((a) => a.id),
              model,
              // Without attachments the server picks: follow-up edit if a storyboard exists,
              // otherwise polish. The chip forces a fresh polish of a new idea.
              ...(!attachedAssets.length && chip === 'polish' ? { intent: 'polish' } : {}),
            },
        (e) => {
          if (!live()) return;
          if (e.type === 'start') {
            started = true;
            const user = e.user as DirectorMessage;
            const assistant = e.assistant as DirectorMessage;
            setActive((a) =>
              a
                ? {
                    ...a,
                    running: true,
                    messages: [
                      ...a.messages.filter((m) => m.id !== tempId && m.id !== user.id),
                      user,
                      assistant,
                    ],
                  }
                : a,
            );
          } else if (e.type === 'status') setStatus(String(e.text || ''));
          else if (e.type === 'attachments') {
            // The server read the pasted link: show the video / images in the user's bubble.
            const user = e.message as DirectorMessage;
            setActive((a) =>
              a ? { ...a, messages: a.messages.map((m) => (m.id === user.id ? user : m)) } : a,
            );
            void onRefresh();
          }
          else if (e.type === 'delta')
            setActive((a) => {
              if (!a) return a;
              const msgs = [...a.messages];
              const last = msgs[msgs.length - 1];
              if (last?.role !== 'assistant') return a;
              msgs[msgs.length - 1] = {
                ...last,
                content: last.content + ((e.content as string) || ''),
                reasoning: last.reasoning + ((e.reasoning as string) || ''),
              };
              return { ...a, messages: msgs };
            });
          else if (e.type === 'done' || e.type === 'error') {
            const m = e.message as DirectorMessage | null;
            setActive((a) =>
              a
                ? {
                    ...a,
                    running: false,
                    messages: m ? a.messages.map((x) => (x.id === m.id ? m : x)) : a.messages,
                  }
                : a,
            );
            if (m?.storyboard) setFocus(m.id);
            if (m?.styleCardId) void loadStyles();
            if (e.type === 'error' && e.error) notify(String(e.error).split('\n')[0]);
            void loadModels();
          }
        },
      );
    } catch (e) {
      notify((e as Error).message);
      if (!started && !regenerate) {
        setActive((a) => (a ? { ...a, messages: a.messages.filter((m) => m.id !== tempId) } : a));
        setText(content);
      }
    } finally {
      if (seq.current === my) {
        setStreaming(false);
        setStatus('');
      }
      void loadList();
    }
  }
  async function stop() {
    if (!active) return;
    try {
      await api(`director/conversations/${active.conversation.id}/stop`, { method: 'POST' });
    } catch (e) {
      notify((e as Error).message);
    }
  }
  async function removeConversation(c: DirectorConversation) {
    if (!confirm(`删除对话「${c.title}」？对话里的分镜一起删除，已经生成的视频保留在素材库。`))
      return;
    try {
      await api('director/conversations/' + c.id, { method: 'DELETE' });
      if (active?.conversation.id === c.id) newConversation();
      await loadList();
    } catch (e) {
      notify((e as Error).message);
    }
  }
  function insertLink(link: string) {
    setText((t) => (t.includes(link) ? t : (t.trim() ? t.trim() + '\n' : '') + link + '\n'));
    setPicked('video');
    if (hasVideo) notify('已经附了一段视频，发送前先移除它，链接才会被读取');
  }
  function addAttachments(items: Asset[]) {
    // Merge by id, newest pick last, so a limit keeps what the user just chose.
    const seen = new Set<string>();
    const pool = [...attachedAssets, ...items]
      .filter((a) => a.kind === 'image' || a.kind === 'video')
      .filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)));
    const videos = pool.filter((a) => a.kind === 'video');
    const images = pool.filter((a) => a.kind === 'image');
    if (videos.length > 1) notify('一次只能附 1 段参考视频，已保留最后选的那段');
    if (images.length > 6) notify('一次最多附 6 张图片，已保留前 6 张');
    const keep = [...images.slice(0, 6), ...videos.slice(-1)];
    setFresh((f) => {
      const next = { ...f };
      for (const a of keep) if (!assets.some((x) => x.id === a.id)) next[a.id] = a;
      return next;
    });
    setAttached(keep.map((a) => a.id));
  }
  async function upload(files: FileList | File[]) {
    const list = Array.from(files).filter(
      (f) => f.type.startsWith('image/') || f.type.startsWith('video/'),
    );
    if (!list.length) {
      notify('只能附图片或视频');
      return;
    }
    setUploading(true);
    try {
      const added = await onUpload(list);
      addAttachments(added);
      if (added.length) setPicked(added.some((a) => a.kind === 'video') ? 'video' : 'image');
    } finally {
      setUploading(false);
    }
  }
  async function patchMessage(
    id: string,
    patch: { storyboard?: Storyboard; shotTasks?: Record<string, string> },
  ) {
    if (!active) return;
    const r = await api<{ message: DirectorMessage }>(
      `director/conversations/${active.conversation.id}/messages/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
    setActive((a) =>
      a ? { ...a, messages: a.messages.map((m) => (m.id === id ? r.message : m)) } : a,
    );
  }
  // ---------- render ----------
  const messages = active?.messages || [];
  const hasBoard = messages.some((m) => m.storyboard);
  const pastedLink = findLinks(text, 1)[0] ?? null;
  const linkPlatform = pastedLink ? platformOf(pastedLink) : null;
  const chip: DirectorIntent | null = hasVideo || (pastedLink && !hasImage)
    ? 'video'
    : hasImage
      ? 'image'
      : (picked ?? (hasBoard ? null : 'polish'));
  const boards = messages.filter((m) => m.storyboard);
  const focused = boards.find((m) => m.id === focus) || boards[boards.length - 1] || null;
  const refImages = (() => {
    if (!focused) return [];
    const at = messages.findIndex((m) => m.id === focused.id);
    for (let i = at - 1; i >= 0; i--)
      if (messages[i].role === 'user' && messages[i].attachments.some((a) => a.kind === 'image'))
        return messages[i].attachments.filter((a) => a.kind === 'image');
    return [];
  })();
  const skill = skills.find((s) => s.id === (active?.conversation.skillId ?? pendingSkill?.id));
  const style = styles.find((s) => s.id === active?.conversation.styleCardId);
  const needsVision = attachedAssets.length > 0 || !!pastedLink;
  const placeholder = hasVideo
    ? '说说你想拍什么，编导会学这条视频的拍法来写。不写也行，会先拆解风格。'
    : hasImage
      ? '想用这些图拍什么？例如：15 秒竖屏带货，突出材质'
      : chip === 'video'
        ? '粘贴抖音 / 小红书 / 快手 / B 站等分享链接，或本机视频路径，再说想怎么拆、拍什么'
        : chip === 'polish'
        ? '写一个想法，扩成完整提示词；也可以直接粘贴抖音 / 小红书 / B 站链接或本机视频路径'
        : '接着改：例如「第 3 镜改成长焦跟拍」「整体换成夜景」「再加一镜收尾」';
  const lastId = messages[messages.length - 1]?.id;
  const shownHistory = list.filter(
    (c) => !historyQ || c.title.toLowerCase().includes(historyQ.toLowerCase()),
  );

  const composer = (
    <div
      className={'dr-composer ' + (active ? '' : 'hero') + (dragging ? ' dragging' : '')}
      onDragEnter={(e) => {
        if (!droppable(e.dataTransfer)) return;
        e.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(e) => {
        if (!droppable(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        if (!droppable(e.dataTransfer)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setDragging(false);
      }}
      onDrop={(e) => {
        dragDepth.current = 0;
        setDragging(false);
        if (e.dataTransfer.files?.length) {
          e.preventDefault();
          void upload(e.dataTransfer.files);
          return;
        }
        // A link dragged from the browser address bar, a page, or a chat window.
        const dropped =
          e.dataTransfer.getData('text/uri-list').split('\n').find((l) => l && !l.startsWith('#')) ||
          e.dataTransfer.getData('text/plain');
        const link = dropped && findLinks(dropped, 1)[0];
        if (!link) return;
        e.preventDefault();
        insertLink(link);
      }}
    >
      {(skill || pendingSkill) && !active && (
        <div className="dr-pills">
          <span className="dr-pill">
            <ScrollText size={13} /> {(skill || pendingSkill)!.title}
            <button aria-label="不用技能" onClick={() => setPendingSkill(null)}>
              <X size={12} />
            </button>
          </span>
        </div>
      )}
      {attachedAssets.length > 0 && (
        <div className="dr-attached">
          {attachedAssets.map((a, i) => (
            <figure key={a.id} title={a.name}>
              {a.kind === 'video' ? (
                <video src={mediaUrl(a.id) + '#t=0.1'} muted preload="metadata" />
              ) : (
                <img src={mediaUrl(a.id)} alt={a.name} />
              )}
              <figcaption>
                {a.kind === 'video'
                  ? `视频 · ${a.duration.toFixed(0)} 秒`
                  : `参考图 ${attachedAssets.filter((x, n) => x.kind === 'image' && n <= i).length}`}
              </figcaption>
              <button
                aria-label={'移除 ' + a.name}
                onClick={() => setAttached(attached.filter((x) => x !== a.id))}
              >
                <X size={12} />
              </button>
            </figure>
          ))}
          {hasVideo && (
            <small className="dr-attach-note">逐帧扫描剪辑点和闪帧，按镜头排联系表给模型看；只看画面不听声音，超过 2 分钟只看前 2 分钟（写「前 30 秒」可缩小范围）</small>
          )}
        </div>
      )}
      {pastedLink && !hasVideo && (
        <div className="dr-linkchip" role="status">
          <Link2 size={13} />
          <span>
            发送后自动读取这个{PLATFORM_NAMES[linkPlatform!]}
            {linkPlatform === 'local' ? '文件' : '链接'}里的视频，再按镜头拆解
          </span>
          {linkPlatform &&
            linkCaps?.platforms.includes(linkPlatform) &&
            linkCaps.local &&
            !linkCaps.logins[linkPlatform] && (
              <button type="button" className="link" onClick={() => void login(linkPlatform)}>
                读不到？先登录{PLATFORM_NAMES[linkPlatform]}
              </button>
            )}
        </div>
      )}
      <textarea
        aria-label="和 AI 编导说"
        value={text}
        maxLength={8000}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData.files).filter(
            (f) => f.type.startsWith('image/') || f.type.startsWith('video/'),
          );
          if (!files.length) return;
          e.preventDefault();
          void upload(files);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
      />
      {dragging && (
        <div className="dr-drop" aria-hidden="true">
          <ImagePlus size={22} />
          <strong>松手就附到这条消息</strong>
          <small>图片最多 6 张，参考视频 1 段；链接会自动读取</small>
        </div>
      )}
      <div className="dr-composer-bar">
        <AttachMenu
          open={menu}
          setOpen={setMenu}
          uploading={uploading}
          assets={[...assets, ...pickable]}
          attached={attached}
          linkCaps={linkCaps}
          onLink={() => {
            const v = prompt('粘贴视频链接（抖音 / 小红书 / 快手 / B 站 / YouTube / 任意网页）或本机文件路径：');
            const link = v && findLinks(v, 1)[0];
            if (v && !link) notify('没认出链接：要以 http(s):// 开头，或是 C:\\… 这样的本机路径');
            if (link) insertLink(link);
          }}
          onLogin={(p) => void login(p)}
          onRecheck={() => void loadLinks(true)}
          onImage={() => {
            setPicked('image');
            imageInput.current?.click();
          }}
          onVideo={() => {
            setPicked('video');
            videoInput.current?.click();
          }}
          onPick={(a) => {
            addAttachments([a]);
            setPicked(a.kind === 'video' ? 'video' : 'image');
          }}
        />
        <div className="dr-intents" role="radiogroup" aria-label="这次要做什么">
          {INTENTS.map((it) => (
            <button
              key={it.id}
              type="button"
              role="radio"
              aria-checked={chip === it.id}
              title={it.hint}
              className={'dr-intent ' + (chip === it.id ? 'on' : '')}
              onClick={() => {
                if (it.id === 'image') {
                  setPicked('image');
                  if (hasVideo) {
                    setAttached(attached.filter((id) => kindOf(id) !== 'video'));
                    notify('看图写脚本不带参考视频，已去掉视频');
                  }
                  imageInput.current?.click();
                } else if (it.id === 'video') {
                  setPicked('video');
                  if (hasImage) {
                    setAttached(attached.filter((id) => kindOf(id) !== 'image'));
                    notify('拆解视频不带参考图，已去掉图片');
                  }
                  videoInput.current?.click();
                } else {
                  if (attached.length) notify('优化提示词不带附件，已清空');
                  setAttached([]);
                  setPicked('polish');
                }
              }}
            >
              {it.id === 'polish' ? (
                <Lightbulb size={13} />
              ) : it.id === 'image' ? (
                <ImagePlus size={13} />
              ) : (
                <Video size={13} />
              )}
              {it.name}
            </button>
          ))}
        </div>
        <span className="dr-spacer" />
        <ModelPicker
          models={models}
          value={model}
          auto={auto}
          needsVision={needsVision}
          error={modelError}
          onChange={chooseModel}
        />
        {streaming || active?.running ? (
          <button
            className="dr-send stop"
            aria-label="停止"
            title="停止生成"
            onClick={() => void stop()}
          >
            <Square size={14} />
          </button>
        ) : (
          <button
            className="dr-send"
            aria-label="发送"
            title="发送（Enter），换行用 Shift+Enter"
            disabled={paused || (!text.trim() && !attachedAssets.length)}
            onClick={() => void send()}
          >
            <ArrowUp size={17} />
          </button>
        )}
      </div>
      <input
        ref={imageInput}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void upload(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={videoInput}
        type="file"
        accept="video/mp4,video/webm,video/quicktime"
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void upload(e.target.files);
          e.target.value = '';
        }}
      />
    </div>
  );

  return (
    <section className="dr-page">
      <div className="dr-top">
        <aside className="dr-history" aria-label="历史对话">
          <button className="secondary small dr-new" onClick={newConversation}>
            <MessageSquarePlus size={15} /> 新对话
          </button>
          <label className="dr-history-search">
            <Search size={13} />
            <input
              value={historyQ}
              onChange={(e) => setHistoryQ(e.target.value)}
              placeholder="搜索对话"
              aria-label="搜索对话"
            />
          </label>
          <div className="dr-history-list">
            {shownHistory.map((c) => (
              <div
                key={c.id}
                className={'dr-history-item ' + (active?.conversation.id === c.id ? 'on' : '')}
              >
                {' '}
                <button onClick={() => void open(c.id)}>
                  <strong>{c.title}</strong>
                  <small>
                    {c.storyboardTitle
                      ? '分镜：' + c.storyboardTitle
                      : `${c.messageCount || 0} 条消息`}{' '}
                    · {ago(c.updatedAt)}
                  </small>
                </button>
                <button
                  className="icon-button"
                  aria-label={'删除对话 ' + c.title}
                  onClick={() => void removeConversation(c)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
            {!shownHistory.length && (
              <p className="muted">{historyQ ? '没有匹配的对话' : '还没有对话'}</p>
            )}
          </div>
        </aside>
        <div className="dr-main">
          {paused && <div className="notice warning">管理员已暂停 AI 编导，暂时不能发送。</div>}
          {!active ? (
            <div className="dr-landing">
              <h1>AI 编导</h1>
              <p>写一个想法、传一张图或一段参考视频，编导帮你写成能直接生成的分镜脚本。</p>
              {composer}
              <div className="dr-examples">
                {(chip === 'video'
                  ? EXAMPLES.video
                  : chip === 'image'
                    ? EXAMPLES.image
                    : EXAMPLES.polish
                ).map((x) => (
                  <button key={x} className="chip" onClick={() => setText(x)}>
                    {x}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="dr-work">
              <section className="dr-chat panel">
                <ChatHeader
                  conversation={active.conversation}
                  skill={skill || null}
                  style={style || null}
                  styles={styles}
                  open={stylesOpen}
                  setOpen={setStylesOpen}
                  onTitle={(title) => void patchConversation({ title })}
                  onSkill={() => void patchConversation({ skillId: null })}
                  onStyle={(id) => void patchConversation({ styleCardId: id })}
                  onStylesChanged={loadStyles}
                  notify={notify}
                />
                <BriefBar
                  brief={active.conversation.brief}
                  onSave={(brief) => void patchConversation({ brief })}
                />
                <div className="dr-messages" ref={scroller}>
                  {messages.map((m) => (
                    <MessageView
                      key={m.id}
                      m={m}
                      last={m.id === lastId}
                      live={streaming && m.id === lastId}
                      status={m.id === lastId ? status : ''}
                      focused={focused?.id === m.id}
                      styleCard={styles.find((s) => s.id === m.styleCardId) || null}
                      styleInUse={active.conversation.styleCardId}
                      onFocus={() => setFocus(m.id)}
                      onRegenerate={() => void send(true)}
                      onUseStyle={(id) => void patchConversation({ styleCardId: id })}
                    />
                  ))}
                </div>
                {composer}
              </section>
              <StoryboardPanel
                message={focused}
                versions={boards}
                onFocus={setFocus}
                refImages={refImages}
                tasks={tasks}
                assets={assets}
                health={health}
                availableQuota={availableQuota}
                onPatch={patchMessage}
                onSeed={onSeed}
                onOpenProject={onOpenProject}
                onRefresh={onRefresh}
                notify={notify}
              />
            </div>
          )}
        </div>
      </div>
      <SkillLibrary
        skills={skills}
        categories={categories}
        activeId={active?.conversation.skillId ?? pendingSkill?.id ?? null}
        isAdmin={isAdmin}
        assets={assets}
        videoModels={health?.videoModels || []}
        onApply={(s) => void applySkill(s)}
        onChanged={loadSkills}
        onUpload={onUpload}
        notify={notify}
      />
    </section>
  );
}

function ago(iso: string) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return '刚刚';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
  if (s < 86400 * 7) return Math.floor(s / 86400) + ' 天前';
  return new Date(iso).toLocaleDateString('zh-CN');
}

const droppable = (dt: DataTransfer) =>
  Array.from(dt.types).some((t) => t === 'Files' || t === 'text/uri-list' || t === 'text/plain');

function AttachMenu({
  open,
  setOpen,
  uploading,
  assets,
  attached,
  linkCaps,
  onImage,
  onVideo,
  onPick,
  onLink,
  onLogin,
  onRecheck,
}: {
  open: boolean;
  setOpen: (v: boolean) => void;
  uploading: boolean;
  assets: Asset[];
  attached: string[];
  linkCaps: LinkCaps | null;
  onImage: () => void;
  onVideo: () => void;
  onPick: (a: Asset) => void;
  onLink: () => void;
  onLogin: (p: LinkPlatform) => void;
  onRecheck: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) =>
      ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const media = assets
    .filter((a) => (a.kind === 'image' || a.kind === 'video') && !attached.includes(a.id))
    .slice(0, 40);
  return (
    <div className="dr-attach" ref={ref}>
      <button
        type="button"
        className="dr-attach-button"
        aria-label="添加附件"
        aria-expanded={open}
        disabled={uploading}
        onClick={() => setOpen(!open)}
      >
        {uploading ? <LoaderCircle size={16} className="spin" /> : <Plus size={17} />}
      </button>
      {open && (
        <div className="dr-attach-panel">
          <button
            onClick={() => {
              setOpen(false);
              onImage();
            }}
          >
            <ImagePlus size={15} /> 上传图片 <small>最多 6 张</small>
          </button>
          <button
            onClick={() => {
              setOpen(false);
              onVideo();
            }}
          >
            <Video size={15} /> 上传参考视频 <small>1 段</small>
          </button>
          <button
            onClick={() => {
              setOpen(false);
              onLink();
            }}
          >
            <Link2 size={15} /> 从链接读取 <small>抖音 / 小红书 / 本机路径…</small>
          </button>
          {linkCaps && (
            <>
              <div className="dr-attach-group">
                <LogIn size={13} /> 平台登录
                <small className="muted">
                  {linkCaps.local
                    ? '登录一次，之后读链接就用这个身份'
                    : '服务器部署：在 .env 里配 YTDLP_COOKIES'}
                </small>
              </div>
              {linkCaps.local && (
                <div className="dr-logins">
                  {LOGIN_ORDER.filter((p) => linkCaps.platforms.includes(p)).map((p) => (
                    <button
                      key={p}
                      type="button"
                      className={linkCaps.logins[p] ? 'on' : ''}
                      disabled={!linkCaps.browser || !!linkCaps.loginOpen}
                      title={
                        linkCaps.logins[p]
                          ? `已登录${PLATFORM_NAMES[p]}，点这里可以重新登录`
                          : `在这台电脑上打开${PLATFORM_NAMES[p]}登录窗口`
                      }
                      onClick={() => {
                        setOpen(false);
                        onLogin(p);
                      }}
                    >
                      {linkCaps.logins[p] ? <CheckCircle2 size={12} /> : null}
                      {linkCaps.loginOpen === p ? '登录中…' : PLATFORM_NAMES[p]}
                    </button>
                  ))}
                </div>
              )}
              <p className="dr-linktools muted">
                浏览器：{linkCaps.browser || '没找到 Edge / Chrome'} · yt-dlp：
                {linkCaps.ytdlp || '未安装（可选）'} · 口播转写：{linkCaps.transcriber || '未配置（可选）'}{' '}
                <button type="button" className="link" onClick={onRecheck}>
                  重新检测
                </button>
              </p>
            </>
          )}
          <div className="dr-attach-group">
            <FolderOpen size={13} /> 从素材库选
          </div>
          <div className="dr-attach-grid">
            {media.map((a) => (
              <button
                key={a.id}
                title={a.name}
                onClick={() => {
                  onPick(a);
                  setOpen(false);
                }}
              >
                {a.kind === 'video' ? (
                  <video src={mediaUrl(a.id) + '#t=0.1'} muted preload="metadata" />
                ) : (
                  <img src={mediaUrl(a.id)} alt="" loading="lazy" />
                )}
                {a.kind === 'video' && <em>{a.duration.toFixed(0)}s</em>}
              </button>
            ))}
            {!media.length && <p className="muted">素材库里还没有图片或视频</p>}
          </div>
        </div>
      )}
    </div>
  );
}

function ChatHeader({
  conversation,
  skill,
  style,
  styles,
  open,
  setOpen,
  onTitle,
  onSkill,
  onStyle,
  onStylesChanged,
  notify,
}: {
  conversation: DirectorConversation;
  skill: Skill | null;
  style: StyleCard | null;
  styles: StyleCard[];
  open: boolean;
  setOpen: (v: boolean) => void;
  onTitle: (t: string) => void;
  onSkill: () => void;
  onStyle: (id: string | null) => void;
  onStylesChanged: () => Promise<void>;
  notify: (s: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(conversation.title);
  useEffect(() => setTitle(conversation.title), [conversation.title]);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) =>
      ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  async function rename(s: StyleCard) {
    const name = prompt('风格卡名称', s.name)?.trim();
    if (!name) return;
    try {
      await api('director/styles/' + s.id, {
        method: 'PATCH',
        body: JSON.stringify({ name: name.slice(0, 30) }),
      });
      await onStylesChanged();
    } catch (e) {
      notify((e as Error).message);
    }
  }
  async function remove(s: StyleCard) {
    if (!confirm(`删除风格卡「${s.name}」？`)) return;
    try {
      await api('director/styles/' + s.id, { method: 'DELETE' });
      if (conversation.styleCardId === s.id) onStyle(null);
      await onStylesChanged();
    } catch (e) {
      notify((e as Error).message);
    }
  }
  return (
    <header className="dr-chat-head">
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (title.trim()) onTitle(title.trim().slice(0, 60));
            setEditing(false);
          }}
        >
          <input
            autoFocus
            value={title}
            maxLength={60}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => setEditing(false)}
            aria-label="对话标题"
          />
        </form>
      ) : (
        <h2>
          {conversation.title}
          <button className="icon-button" aria-label="重命名" onClick={() => setEditing(true)}>
            <Pencil size={13} />
          </button>
        </h2>
      )}
      <div className="dr-pills">
        {skill && (
          <span className="dr-pill" title={skill.summary}>
            <ScrollText size={13} /> {skill.title}
            <button aria-label="不用技能" onClick={onSkill}>
              <X size={12} />
            </button>
          </span>
        )}
        <div className="dr-style-pick" ref={ref}>
          <button
            className={'dr-pill ' + (style ? '' : 'ghost')}
            onClick={() => setOpen(!open)}
            aria-expanded={open}
          >
            <Palette size={13} /> {style ? style.name : '风格卡'}
          </button>
          {open && (
            <div className="dr-style-panel">
              <p className="muted">
                风格卡来自「拆解视频风格」。选中后，这个对话之后写的脚本都会沿用它的拍法。
              </p>
              {style && (
                <button
                  className="text-button"
                  onClick={() => {
                    onStyle(null);
                    setOpen(false);
                  }}
                >
                  不用风格卡
                </button>
              )}
              {styles.map((s) => (
                <div key={s.id} className={'dr-style-row ' + (style?.id === s.id ? 'on' : '')}>
                  <button
                    title={styleSummary(s.style)}
                    onClick={() => {
                      onStyle(s.id);
                      setOpen(false);
                    }}
                  >
                    <strong>{s.name}</strong>
                    <small>{s.style.keywords.join(' · ') || s.style.mood}</small>
                  </button>
                  <button
                    className="icon-button"
                    aria-label="重命名风格卡"
                    onClick={() => void rename(s)}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    className="icon-button"
                    aria-label="删除风格卡"
                    onClick={() => void remove(s)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
              {!styles.length && (
                <p className="muted">还没有风格卡。附一段参考视频发给编导，就会生成一张。</p>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}

function MessageView({
  m,
  last,
  live,
  status,
  focused,
  styleCard,
  styleInUse,
  onFocus,
  onRegenerate,
  onUseStyle,
}: {
  m: DirectorMessage;
  last: boolean;
  live: boolean;
  status: string;
  focused: boolean;
  styleCard: StyleCard | null;
  styleInUse: string | null;
  onFocus: () => void;
  onRegenerate: () => void;
  onUseStyle: (id: string) => void;
}) {
  if (m.role === 'user')
    return (
      <div className="dr-msg user">
        {m.attachments.length > 0 && (
          <div className="dr-msg-atts">
            {m.attachments.map((a, i) => (
              <figure key={a.assetId + i}>
                {a.kind === 'video' ? (
                  <video src={mediaUrl(a.assetId) + '#t=0.1'} muted preload="metadata" />
                ) : (
                  <img src={mediaUrl(a.assetId)} alt={a.name} />
                )}
                <figcaption>
                  {a.link && a.link.platform !== 'local' ? PLATFORM_NAMES[a.link.platform] + ' · ' : ''}
                  {a.kind === 'video'
                    ? `视频 ${a.duration.toFixed(0)}s`
                    : `图${m.attachments.filter((x, n) => x.kind === 'image' && n <= i).length}`}
                </figcaption>
              </figure>
            ))}
          </div>
        )}
        {m.attachments.find((a) => a.link)?.link && (
          <p className="dr-linkmeta">
            {(() => {
              const l = m.attachments.find((a) => a.link)!.link!;
              const how =
                l.method === 'record' ? '边播边录' : l.method === 'ytdlp' ? 'yt-dlp' : l.method === 'local' ? '本机文件' : '已读取';
              return [
                `${PLATFORM_NAMES[l.platform]} · ${how}`,
                l.author && '@' + l.author,
                l.title && '「' + l.title.split('\n')[0].slice(0, 40) + '」',
                l.transcript && '含口播转写',
              ]
                .filter(Boolean)
                .join(' ');
            })()}
          </p>
        )}
        {m.content && <p>{m.content}</p>}
      </div>
    );
  const streamingNow = m.status === 'streaming';
  const prose = visibleText(m.content);
  const writing = streamingNow ? writingBlock(m.content) : null;
  const board = m.storyboard;
  return (
    <div className="dr-msg assistant">
      <div className="dr-msg-head">
        <Clapperboard size={14} /> AI 编导 {m.model && <em>{m.model}</em>}
      </div>
      {m.reasoning && (
        <details className="dr-think" open={streamingNow && !prose}>
          <summary>
            <Brain size={13} /> {streamingNow && !prose ? '正在思考…' : '思考过程'}
          </summary>
          <pre>{m.reasoning}</pre>
        </details>
      )}
      {streamingNow && status && (
        <p className="dr-status">
          <LoaderCircle size={13} className="spin" /> {status}
        </p>
      )}
      {streamingNow && !m.reasoning && !prose && !status && (
        <p className="dr-status">
          <LoaderCircle size={13} className="spin" /> 等待模型回复…看图、拆视频和长脚本常要 20–40 秒
        </p>
      )}
      {prose && <Markdown text={prose} />}
      {writing && (
        <p className="dr-status">
          <LoaderCircle size={13} className="spin" />{' '}
          {writing === 'storyboard' ? '正在写分镜…' : '正在整理风格卡…'}
        </p>
      )}
      {styleCard && (
        <div className="dr-style-card">
          <div>
            <Palette size={14} />
            <strong>风格卡：{styleCard.name}</strong>
            {styleInUse === styleCard.id ? (
              <span className="mini-tag">已用于本对话</span>
            ) : (
              <button className="text-button" onClick={() => onUseStyle(styleCard.id)}>
                后续脚本都沿用它
              </button>
            )}
          </div>
          <pre>{styleSummary(styleCard.style)}</pre>
          {styleCard.style.keywords.length > 0 && (
            <p className="dr-style-keys">
              {styleCard.style.keywords.map((k) => (
                <span key={k}>{k}</span>
              ))}
            </p>
          )}
        </div>
      )}
      {board && (
        <button className={'dr-board-chip ' + (focused ? 'on' : '')} onClick={onFocus}>
          <Sparkles size={14} />
          <span>
            <strong>{board.title}</strong>
            <small>
              {board.shots.length} 镜 · {totalSeconds(board)} 秒 · {board.aspectRatio}
            </small>
          </span>
          <em>{focused ? '右侧查看中' : '在右侧打开'}</em>
        </button>
      )}
      {m.error && <TaskError text={m.error} status="failed" />}
      {m.status === 'partial' && !m.error && (
        <p className="dr-status muted">回复没写完就断了（可能是网络或服务重启）。</p>
      )}
      {m.status === 'stopped' && <p className="dr-status muted">已停止。</p>}
      {last && !streamingNow && !live && (
        <div className="dr-msg-actions">
          <button className="text-button" onClick={onRegenerate}>
            <RotateCcw size={13} /> 重新生成
          </button>
        </div>
      )}
    </div>
  );
}
