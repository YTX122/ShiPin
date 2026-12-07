'use client';
import { useState, useRef, useEffect } from 'react';
import {
  Sparkles,
  ImagePlus,
  Video,
  ArrowUpRight,
  Upload,
  Play,
  ArrowRight,
  ShieldCheck,
  Clock3,
  Ratio,
  Settings2,
  Film,
  CheckCircle2,
  X,
  ChevronLeft,
} from 'lucide-react';
import type {
  Asset,
  VideoTask,
  ProviderHealth,
  Mode,
  GenerationInput,
  Resolution,
  ImageRole,
} from '@/shared/types';
import { api, mediaUrl, ApiError } from './client';
import { videoCapabilitiesFor, videoVendorLabel } from '@/shared/capabilities';
import { TaskList } from './Studio';
import { planClips } from '@/shared/clips';
export default function Generate({
  userId,
  availableQuota,
  onConfigure,
  assets,
  tasks,
  health,
  onRefresh,
  onUpload,
  onEditor,
  notify,
  seed,
}: {
  userId: string;
  availableQuota: number;
  onConfigure?: () => void;
  assets: Asset[];
  tasks: VideoTask[];
  health: ProviderHealth | null;
  onRefresh: () => Promise<void>;
  onUpload: (f: FileList | File[]) => Promise<Asset[]>;
  onEditor: () => void;
  notify: (s: string) => void;
  /** A prompt handed over from AI 编导: opens text-to-video with it as the draft. */
  seed?: { prompt: string; nonce: number } | null;
}) {
  const [mode, setMode] = useState<Mode>('text');
  const [drafts, setDrafts] = useState<Record<Mode, string>>({ text: '', image: '', video: '' });
  // Ordered reference videos for video mode. Ranges come from the prompt, not from inputs.
  const [videoClips, setVideoClips] = useState<string[]>([]);
  // Ordered reference images for image mode: first frame, first+last, or multi-image reference.
  // Text-to-video and video-to-video do not take reference images.
  const [refs, setRefs] = useState<string[]>([]);
  const [imageRole, setImageRole] = useState<ImageRole>('first_frame');
  const [seconds, setSeconds] = useState(6);
  const [ratio, setRatio] = useState<GenerationInput['aspectRatio']>('16:9');
  const [resolution, setResolution] = useState<Resolution>('720p');
  const [preprocessor, setPreprocessor] = useState<GenerationInput['preprocessor']>('depth');
  const [strength, setStrength] = useState(0.8);
  const [consent, setConsent] = useState(false);
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const pending = useRef<{ key: string; body: string } | null>(null);
  const submitting = useRef(false);
  const pendingSlot = 'zomio-pending-generation:' + userId;
  // The form used to reset on every unmount, which is what "switching pages loses my settings"
  // was: this page is unmounted when you go to 素材库 and back. Mirror the whole form instead.
  const formSlot = 'zomio-generate-form:' + userId;
  const [restored, setRestored] = useState(false);
  const [unknown, setUnknown] = useState(false);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(formSlot);
      if (!raw) return;
      const s = JSON.parse(raw) as Record<string, unknown>;
      if (s.mode === 'text' || s.mode === 'image' || s.mode === 'video') setMode(s.mode);
      const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, 4000) : undefined);
      const savedDrafts = (s.drafts || {}) as Record<string, unknown>;
      setDrafts((d) => ({
        text: text(savedDrafts.text) ?? d.text,
        image: text(savedDrafts.image) ?? d.image,
        video: text(savedDrafts.video) ?? d.video,
      }));
      const ids = (v: unknown) =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 30) : [];
      // Accept the older { text, image } shape too, so an existing draft still restores.
      const savedRefs = s.refs as unknown;
      if (Array.isArray(savedRefs)) setRefs(ids(savedRefs));
      else if (savedRefs && typeof savedRefs === 'object')
        setRefs(ids((savedRefs as Record<string, unknown>).image));
      setVideoClips(ids(s.videoClips).slice(0, 8));
      if (typeof s.seconds === 'number') setSeconds(s.seconds);
      if (typeof s.ratio === 'string') setRatio(s.ratio as GenerationInput['aspectRatio']);
      if (typeof s.resolution === 'string') setResolution(s.resolution as Resolution);
      if (
        s.imageRole === 'first_frame' ||
        s.imageRole === 'first_last' ||
        s.imageRole === 'reference'
      )
        setImageRole(s.imageRole);
      if (typeof s.preprocessor === 'string')
        setPreprocessor(s.preprocessor as GenerationInput['preprocessor']);
      if (typeof s.strength === 'number') setStrength(s.strength);
      if (typeof s.model === 'string') setModel(s.model);
    } catch {
      // A corrupt draft must never block the page; just start from defaults.
    } finally {
      setRestored(true);
    }
  }, [formSlot]);
  useEffect(() => {
    if (!restored) return;
    try {
      localStorage.setItem(
        formSlot,
        JSON.stringify({
          mode,
          drafts,
          refs,
          videoClips,
          seconds,
          ratio,
          resolution,
          imageRole,
          preprocessor,
          strength,
          model,
        }),
      );
    } catch {}
  }, [
    restored,
    formSlot,
    mode,
    drafts,
    refs,
    videoClips,
    seconds,
    ratio,
    resolution,
    imageRole,
    preprocessor,
    strength,
    model,
  ]);
  useEffect(() => {
    if (!seed) return;
    setMode('text');
    setDrafts((d) => ({ ...d, text: seed.prompt.slice(0, 4000) }));
    notify('已把编导的提示词放进「文生视频」，调好参数再生成');
  }, [seed?.nonce]);
  useEffect(() => {
    try {
      const value = localStorage.getItem(pendingSlot);
      if (value) {
        const saved = JSON.parse(value);
        if (typeof saved.key !== 'string' || typeof saved.body !== 'string')
          throw new Error('Invalid draft');
        pending.current = saved;
        setUnknown(true);
      }
    } catch {
      notify('无法恢复待确认的提交记录。请先核对作品任务，不要重复生成。');
      setUnknown(true);
    }
  }, [pendingSlot]);
  const latest = assets.find((a) => a.source === 'ai');
  // Model choice: the user's pick, else the configured default. Capabilities are recomputed for
  // whichever model is active, so the duration / resolution / ratio limits always match it.
  const videoModels = health?.videoModels || [];
  // A remembered pick that was since removed from the list falls back to the default, so the
  // page never submits a model the server would reject.
  const activeModel =
    (model && (videoModels.includes(model) || model === health?.modelId) ? model : '') ||
    health?.modelId ||
    videoModels[0] ||
    '';
  const [refreshingModels, setRefreshingModels] = useState(false);
  async function refreshModels() {
    if (refreshingModels) return;
    setRefreshingModels(true);
    try {
      const r = await api<{ models: string[]; added: number }>(
        'admin/video-service/models/refresh',
        { method: 'POST', body: '{}' },
      );
      await onRefresh();
      notify(
        r.added
          ? `已从网关新增 ${r.added} 个模型，下拉里可以直接选`
          : `模型列表已是最新（共 ${r.models.length} 个）`,
      );
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setRefreshingModels(false);
    }
  }
  const modelCaps =
    health?.provider === 'seedance' && activeModel
      ? videoCapabilitiesFor(activeModel)
      : health?.capabilities || [];
  const capability = modelCaps.find((c) => c.input === mode);
  const textCapability = modelCaps.find((c) => c.input === 'text');
  // Same rules as the server: whole video by default, prompt ranges, seam trimming.
  const clipAssets = videoClips
    .map((id) => assets.find((a) => a.id === id))
    .filter((a): a is Asset => !!a && a.kind === 'video');
  const clipLimits = capability?.referenceVideos ?? {
    maxCount: 8,
    maxTotal: seconds,
    minEach: 0.5,
  };
  const clipPlan = planClips(
    clipAssets.map((a) => a.duration),
    drafts.video,
    clipLimits,
  );
  const clipsOk = mode !== 'video' || !clipPlan.error;
  const relayMissing = mode === 'video' && health?.videoRelayReady === false;
  const ready = health?.configured && health.enabled && !!capability && !relayMissing;
  const selectedModel = activeModel || capability?.modelId;
  const refMax = capability?.referenceImages ?? 0;
  // Drop references whose asset was deleted from the library.
  const picked = refs
    .map((id) => assets.find((a) => a.id === id))
    .filter((a): a is Asset => !!a && a.kind === 'image');
  const role: ImageRole | null = mode === 'image' ? imageRole : null;
  const slotMax = role === 'first_frame' ? 1 : role === 'first_last' ? 2 : refMax;
  const imagesOk =
    mode === 'video'
      ? clipsOk
      : mode === 'text'
        ? true
        : role === 'first_frame'
          ? picked.length === 1
          : role === 'first_last'
            ? picked.length === 2
            : picked.length >= 1 && picked.length <= refMax;
  // Multi-image reference has no ratio restriction, so it can use every output ratio.
  const ratioOptions =
    mode === 'image' && role === 'reference'
      ? ['adaptive', ...(textCapability?.aspectRatios || [])]
      : capability?.aspectRatios || [];
  useEffect(() => {
    setConsent(false);
  }, [health?.provider, selectedModel, mode]);
  useEffect(() => {
    if (!capability) return;
    if (!capability.durations.includes(seconds))
      setSeconds(capability.durations.includes(5) ? 5 : capability.durations[0]);
    if (mode !== 'video' && ratioOptions.length && !ratioOptions.includes(ratio))
      setRatio(ratioOptions[0] as GenerationInput['aspectRatio']);
    if (!capability.resolutions.includes(resolution) && capability.resolutions[0] !== 'auto')
      setResolution(
        (capability.resolutions.includes('720p')
          ? '720p'
          : capability.resolutions[0]) as Resolution,
      );
  }, [capability, seconds, ratio, resolution, mode, ratioOptions.join()]);
  // Fall back to single first frame when the model cannot do the selected image mode.
  useEffect(() => {
    if (!capability || mode !== 'image') return;
    if (imageRole === 'reference' && !refMax) setImageRole('first_frame');
    if (imageRole === 'first_last' && !capability.firstLastFrame) setImageRole('first_frame');
  }, [capability, mode, imageRole, refMax]);
  function addRefs(ids: string[]) {
    if (mode !== 'image' || !ids.length) return;
    let nextRole = role;
    // Several images in first-frame mode almost always mean "use them all": switch modes.
    if (imageRole === 'first_frame' && ids.length + picked.length > 1) {
      if (refMax > 1) {
        nextRole = 'reference';
        setImageRole('reference');
        notify('已切换为「多图参考」：模型会参考所有图片中的人物、物体和风格。');
      } else {
        // Single-slot mode: the newest image replaces the old one.
        setRefs([ids[ids.length - 1]]);
        return;
      }
    }
    const max = nextRole === 'first_frame' ? 1 : nextRole === 'first_last' ? 2 : refMax;
    setRefs((r) => {
      const merged = [...r, ...ids.filter((id) => !r.includes(id))];
      if (merged.length > max) notify(`最多 ${max} 张，已保留前 ${max} 张。`);
      return merged.slice(0, max);
    });
  }
  function removeRef(id: string) {
    setRefs((r) => r.filter((x) => x !== id));
  }
  function moveRef(index: number) {
    if (index < 1) return;
    setRefs((r) => {
      const list = [...r];
      [list[index - 1], list[index]] = [list[index], list[index - 1]];
      return list;
    });
  }
  const slotLabel = (n: number) =>
    role === 'first_frame'
      ? '首帧'
      : role === 'first_last'
        ? n === 0
          ? '首帧'
          : '尾帧'
        : `图${n + 1}`;
  const isSeedance = health?.provider === 'seedance';
  const ratioLabel: Record<string, string> = {
    '16:9': '16:9 横屏',
    '9:16': '9:16 竖屏',
    '1:1': '1:1 方形',
    '4:3': '4:3 横屏',
    '3:4': '3:4 竖屏',
    '21:9': '21:9 宽银幕',
    adaptive: '跟随参考图',
    source: '跟随参考视频',
  };
  const activeTask = tasks.find(
    (t) =>
      t.kind === 'generation' &&
      ['queued', 'submitting', 'running', 'cancelling'].includes(t.status),
  );
  const modes = [
    { id: 'text', name: '文生视频', icon: Sparkles, desc: '让文字，成为画面' },
    { id: 'image', name: '图生视频', icon: ImagePlus, desc: '让静态，有了生命' },
    { id: 'video', name: '视频生视频', icon: Video, desc: '同一个动作，新的想象' },
  ];
  async function submit(retry = false) {
    if (submitting.current || (unknown && !retry)) return;
    submitting.current = true;
    setBusy(true);
    let accepted = false;
    try {
      if (!pending.current) {
        if (unknown) throw new Error('没有可恢复的提交编号，请先联系管理员核对任务。');
        const request = {
          key: crypto.randomUUID(),
          body: JSON.stringify({
            kind: 'generation',
            input: {
              mode,
              prompt: drafts[mode],
              duration: seconds,
              aspectRatio: ratio,
              ...(health?.provider === 'seedance' && activeModel ? { model: activeModel } : {}),
              ...(capability?.resolutions[0] !== 'auto' ? { resolution } : {}),
              ...(mode === 'video'
                ? {
                    videoClips: clipAssets.map((a) => ({ assetId: a.id })),
                    assetId: clipAssets[0].id,
                  }
                : picked.length
                  ? {
                      assetIds: picked.map((a) => a.id),
                      assetId: picked[0].id,
                      imageRole: role || undefined,
                    }
                  : {}),
              clipStart: 0,
              preprocessor,
              strength,
              consent,
            } satisfies Partial<GenerationInput>,
          }),
        };
        // Persist before sending. Reloads and uncertain responses reuse the exact body and key.
        localStorage.setItem(pendingSlot, JSON.stringify(request));
        pending.current = request;
      }
      await api('tasks', {
        method: 'POST',
        headers: { 'Idempotency-Key': pending.current.key },
        body: pending.current.body,
      });
      accepted = true;
      localStorage.removeItem(pendingSlot);
      pending.current = null;
      setUnknown(false);
      notify('任务已提交，请在下方查看真实进度');
      await onRefresh();
    } catch (e) {
      notify((e as Error).message);
      if (!accepted && pending.current) {
        if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408) {
          localStorage.removeItem(pendingSlot);
          pending.current = null;
          setUnknown(false);
        } else setUnknown(true);
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  function clipLabel(n: number, duration: number) {
    const p = clipPlan.clips[n];
    if (!p) return `共 ${duration.toFixed(1)} 秒`;
    if (p.how === 'full') return `整段 · ${duration.toFixed(1)} 秒`;
    const range = `${p.start.toFixed(1)}–${p.end.toFixed(1)} 秒`;
    if (p.how === 'prompt') return `按描述 · ${range}`;
    const last = n === clipAssets.length - 1 && n > 0;
    const middle = n > 0 && !last;
    return `${last ? '自动取开头' : middle ? '自动取中段' : '自动取结尾'} · ${range}`;
  }
  function addClips(ids: string[]) {
    if (!ids.length) return;
    const max = clipLimits.maxCount;
    setVideoClips((list) => {
      const merged = [...list, ...ids.filter((id) => !list.includes(id))];
      if (merged.length > max) notify(`最多 ${max} 段参考视频，已保留前 ${max} 段。`);
      return merged.slice(0, max);
    });
  }
  async function upload(files: FileList) {
    setUploading(true);
    try {
      const added = await onUpload(files);
      if (mode === 'video') addClips(added.filter((a) => a.kind === 'video').map((a) => a.id));
      else addRefs(added.filter((a) => a.kind === 'image').map((a) => a.id));
    } finally {
      setUploading(false);
    }
  }
  const roleOptions: { id: ImageRole; name: string; hint: string; enabled: boolean }[] = [
    { id: 'first_frame', name: '首帧', hint: '1 张图作为开场画面', enabled: true },
    {
      id: 'first_last',
      name: '首尾帧',
      hint: '2 张图：第 1 张开场，第 2 张收尾',
      enabled: !!capability?.firstLastFrame,
    },
    {
      id: 'reference',
      name: '多图参考',
      hint: `1–${refMax} 张图，参考人物、物体与风格`,
      enabled: refMax > 0,
    },
  ];
  // Text-to-video takes no reference images: the model generates purely from the prompt.
  const showRefs = mode === 'image';
  return (
    <section className="create-page">
      <div className="page-heading">
        <div>
          <h1>创作，从一个想法开始</h1>
          <p>写下画面，选好时长和画幅，生成的镜头可以直接放进编辑器剪成片。</p>
        </div>
        <button className="secondary" onClick={onEditor}>
          打开编辑器 <ArrowUpRight size={16} />
        </button>
      </div>
      <div className="mode-cards">
        {modes.map((m) => (
          <button
            key={m.id}
            className={'mode-card ' + (mode === m.id ? 'selected' : '')}
            onClick={() => setMode(m.id as Mode)}
          >
            <span className="mode-icon">
              <m.icon size={22} />
            </span>
            <span>
              <strong>{m.name}</strong>
              <small>{m.desc}</small>
            </span>
            {mode === m.id ? (
              <span className="mode-check">
                <CheckCircle2 size={17} />
              </span>
            ) : (
              <ArrowUpRight size={17} className="mode-arrow" />
            )}
          </button>
        ))}
      </div>
      <div className="creation-grid">
        <section className="prompt-panel panel">
          <div className="panel-heading">
            <h2>
              <Sparkles size={18} />
              {modes.find((m) => m.id === mode)?.name}
            </h2>
            <span className="mini-tag" title={selectedModel}>
              {selectedModel
                ? isSeedance && selectedModel.toLowerCase().includes('seedance')
                  ? `SEEDANCE ${capability?.version || ''}`.trim()
                  : selectedModel
                      .replace(/[-_/]+/g, ' ')
                      .toUpperCase()
                      .slice(0, 24)
                : isSeedance
                  ? 'SEEDANCE'
                  : 'VIDEO'}
            </span>
          </div>
          <div className="panel-body">
            {mode === 'video' && (
              <div className="reference-section">
                <div className="field-header">
                  <label className="field-title">参考视频</label>
                  <span>
                    {clipAssets.length} / {clipLimits.maxCount} 段
                    {!clipPlan.error && clipAssets.length
                      ? ` · 发送 ${clipPlan.total.toFixed(1)} 秒`
                      : ''}
                    {Number.isFinite(clipLimits.maxTotal) && capability?.referenceVideos
                      ? `（上限 ${clipLimits.maxTotal} 秒）`
                      : ''}
                  </span>
                </div>
                <div className="ref-grid clip-grid" aria-label="已选参考视频">
                  {clipAssets.map((a, n) => {
                    const p = clipPlan.clips[n];
                    return (
                      <figure className="ref-thumb clip-thumb" key={a.id}>
                        <video src={mediaUrl(a.id) + '#t=0.1'} preload="metadata" muted />
                        <span className="ref-badge">视频{n + 1}</span>
                        <figcaption title={a.name}>{a.name}</figcaption>
                        <div className={'clip-range ' + (p?.how || '')}>
                          {clipLabel(n, a.duration)}
                        </div>
                        <div className="ref-actions">
                          {n > 0 && (
                            <button
                              type="button"
                              aria-label={`把视频${n + 1} 前移`}
                              onClick={() =>
                                setVideoClips((list) => {
                                  const next = [...list];
                                  [next[n - 1], next[n]] = [next[n], next[n - 1]];
                                  return next;
                                })
                              }
                            >
                              <ChevronLeft size={14} />
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label={`移除视频${n + 1}`}
                            onClick={() =>
                              setVideoClips((list) => list.filter((id) => id !== a.id))
                            }
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </figure>
                    );
                  })}
                  {clipAssets.length < clipLimits.maxCount && (
                    <button
                      type="button"
                      className="ref-add"
                      disabled={uploading}
                      onClick={() => file.current?.click()}
                    >
                      <Upload size={20} />
                      <strong>
                        {uploading ? '正在上传…' : clipAssets.length ? '继续添加' : '上传视频'}
                      </strong>
                      <small>可多选 · MP4 / WebM</small>
                    </button>
                  )}
                </div>
                <p className="help-text ref-hint">
                  默认读取整段视频。要截取就在下面的描述里写，例如「视频1 第3到8秒」「视频2
                  前5秒」「视频1 最后4秒」「视频2 从12秒开始」。
                  {capability?.referenceVideos
                    ? ` 合计超过 ${clipLimits.maxTotal} 秒且没写范围时，自动截取衔接处：前面的视频取结尾，后面的视频取开头。`
                    : ''}
                </p>
                {clipAssets.length > 0 && clipPlan.error && (
                  <p className="help-text ref-warn">{clipPlan.error}</p>
                )}
                {clipAssets.length < clipLimits.maxCount && (
                  <select
                    aria-label="从素材库添加参考视频"
                    value=""
                    onChange={(e) => e.target.value && addClips([e.target.value])}
                  >
                    <option value="">从素材库添加视频</option>
                    {assets
                      .filter((a) => a.kind === 'video' && !videoClips.includes(a.id))
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}（{a.duration.toFixed(1)} 秒）
                        </option>
                      ))}
                  </select>
                )}
              </div>
            )}
            {showRefs && (
              <div className="reference-section">
                <div className="field-header">
                  <label className="field-title">参考图片</label>
                  <span>
                    {picked.length} / {slotMax || 0}
                  </span>
                </div>
                {mode === 'image' && (
                  <div className="chip-row role-row" role="radiogroup" aria-label="图片用法">
                    {roleOptions.map((o) => (
                      <button
                        key={o.id}
                        type="button"
                        role="radio"
                        aria-checked={imageRole === o.id}
                        disabled={!o.enabled}
                        title={o.enabled ? o.hint : '所选模型不支持'}
                        className={'chip ' + (imageRole === o.id ? 'on' : '')}
                        onClick={() => {
                          setImageRole(o.id);
                          const max =
                            o.id === 'first_frame' ? 1 : o.id === 'first_last' ? 2 : refMax;
                          setRefs((r) => r.slice(0, max));
                        }}
                      >
                        {o.name}
                      </button>
                    ))}
                  </div>
                )}
                <p className="help-text ref-hint">
                  {roleOptions.find((o) => o.id === imageRole)?.hint +
                    (imageRole === 'reference'
                      ? '。提示词里可用「图1」「图2」指代对应图片。'
                      : '。')}
                </p>
                <div className="ref-grid" aria-label="已选参考图">
                  {picked.map((a, n) => (
                    <figure className="ref-thumb" key={a.id}>
                      <img src={mediaUrl(a.id)} alt={a.name} />
                      <span className="ref-badge">{slotLabel(n)}</span>
                      <div className="ref-actions">
                        {n > 0 && (
                          <button
                            type="button"
                            aria-label={`把 ${a.name} 前移`}
                            onClick={() => moveRef(n)}
                          >
                            <ChevronLeft size={14} />
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={`移除 ${a.name}`}
                          onClick={() => removeRef(a.id)}
                        >
                          <X size={14} />
                        </button>
                      </div>
                    </figure>
                  ))}
                  {picked.length < slotMax && (
                    <button
                      type="button"
                      className="ref-add"
                      disabled={uploading}
                      onClick={() => file.current?.click()}
                    >
                      <Upload size={20} />
                      <strong>
                        {uploading ? '正在上传…' : picked.length ? '继续添加' : '上传图片'}
                      </strong>
                      <small>可多选 · PNG / JPG / WebP</small>
                    </button>
                  )}
                </div>
                {picked.length < slotMax && (
                  <select
                    aria-label="从素材库添加图片"
                    value=""
                    onChange={(e) => e.target.value && addRefs([e.target.value])}
                  >
                    <option value="">从素材库添加图片</option>
                    {assets
                      .filter((a) => a.kind === 'image' && !picked.some((p) => p.id === a.id))
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                  </select>
                )}
                {isSeedance && (
                  <p className="help-text ref-warn">
                    火山 Seedance 2.x 会拒绝含真人人脸的图片（写实 AI
                    人像也常被拦），请用插画、3D、动漫风格或不露正脸的图。
                  </p>
                )}
              </div>
            )}
            {mode !== 'text' ? (
              <input
                ref={file}
                type="file"
                multiple
                accept={
                  mode === 'video' ? 'video/mp4,video/webm' : 'image/png,image/jpeg,image/webp'
                }
                hidden
                onChange={(e) => {
                  if (e.target.files) void upload(e.target.files);
                  e.target.value = '';
                }}
              />
            ) : null}
            <div className="field-header">
              <label htmlFor="prompt">
                {mode === 'video' ? '描述要生成的画面（可写截取范围）' : '描述你的画面'}
              </label>
              <span>具体一点，更接近想象</span>
            </div>
            <textarea
              id="prompt"
              className="prompt-input"
              value={drafts[mode]}
              maxLength={4000}
              placeholder={
                mode === 'video'
                  ? isSeedance
                    ? '例如：在视频1和视频2之间补一段 6 秒的过渡，摩托车从视频1的弯道驶出，进入视频2的雨夜街道。保持两段的色调、光线和运镜风格一致。\n需要截取时直接写：视频1 最后5秒，视频2 前4秒。'
                    : '例如：保留人物走路的动作，把街道变成温暖的手绘动画场景，柔和光线，细腻笔触…'
                  : '例如：清晨的山间小屋，薄雾缓缓流动，阳光穿过树叶洒在木质露台上。镜头缓慢向前，电影质感，温暖自然的色调…'
              }
              onChange={(e) => setDrafts({ ...drafts, [mode]: e.target.value })}
            />
            <div className="prompt-foot">
              <span>主体 + 场景 + 动作 + 镜头 + 风格</span>
              <span>{drafts[mode].length} / 4000</span>
            </div>
            <div className="settings-divider">
              <Settings2 size={15} />
              生成设置
            </div>
            {health?.provider === 'seedance' && (
              <div className="setting-block">
                <div className="setting-label">
                  <span>
                    <Film size={15} />
                    视频模型
                  </span>
                  {onConfigure && (
                    <span className="model-tools">
                      <button
                        type="button"
                        className="text-button"
                        disabled={refreshingModels || !health.gatewayConfigured}
                        title="用已保存的密钥重新读取网关模型，新模型自动加入下拉"
                        onClick={() => void refreshModels()}
                      >
                        {refreshingModels ? '读取中…' : '刷新列表'}
                      </button>
                      <button type="button" className="text-button" onClick={onConfigure}>
                        管理模型
                      </button>
                    </span>
                  )}
                </div>
                {videoModels.length || activeModel ? (
                  <select
                    aria-label="视频模型"
                    value={activeModel}
                    onChange={(e) => {
                      // Choosing the default stores '' so a later default change follows along.
                      setModel(e.target.value === health.modelId ? '' : e.target.value);
                      setConsent(false);
                    }}
                  >
                    {(videoModels.includes(activeModel)
                      ? videoModels
                      : [activeModel, ...videoModels]
                    ).map((m) => (
                      <option key={m} value={m}>
                        {m}（{videoVendorLabel(m)}）{m === health.modelId ? ' · 默认' : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <p className="help-text">
                    还没有可用的视频模型。
                    {onConfigure
                      ? '点右上「管理模型」读取并勾选账号可用的模型。'
                      : '请联系管理员在「配置视频服务」里添加模型。'}
                  </p>
                )}
                {activeModel && health.modelId && activeModel !== health.modelId ? (
                  <p className="help-text">
                    本次用 {activeModel}（默认是 {health.modelId}
                    ）。时长、分辨率和比例已按这个模型的上限调整，选择会被记住。
                  </p>
                ) : videoModels.length <= 1 && onConfigure ? (
                  <p className="help-text">
                    下拉里只有 1 个模型。点「刷新列表」从网关读取，或在「管理模型」里勾选更多模型，一次配好以后直接在这里切换。
                  </p>
                ) : null}
              </div>
            )}
            <div className="setting-block">
              <div className="setting-label">
                <span>
                  <Clock3 size={15} />
                  单次时长
                </span>
                <strong>{seconds} 秒</strong>
              </div>
              {capability && capability.durations.length > 4 ? (
                <>
                  <input
                    type="range"
                    aria-label="单次时长"
                    min={capability.durations[0]}
                    max={capability.durations[capability.durations.length - 1]}
                    step={1}
                    value={seconds}
                    onChange={(e) => setSeconds(Number(e.target.value))}
                  />
                  <div className="range-scale">
                    <span>{capability.durations[0]} 秒</span>
                    <span>{capability.durations[capability.durations.length - 1]} 秒</span>
                  </div>
                </>
              ) : (
                <div className="chip-row" role="radiogroup" aria-label="单次时长">
                  {(capability?.durations || []).map((n) => (
                    <button
                      key={n}
                      type="button"
                      role="radio"
                      aria-checked={seconds === n}
                      className={'chip ' + (seconds === n ? 'on' : '')}
                      onClick={() => setSeconds(n)}
                    >
                      {n} 秒
                    </button>
                  ))}
                  {!capability && <span className="muted">配置模型后可选</span>}
                </div>
              )}
            </div>
            <div className="form-grid">
              <div className="setting-block">
                <div className="setting-label">
                  <span>
                    <Film size={15} />
                    分辨率
                  </span>
                </div>
                <div className="chip-row" role="radiogroup" aria-label="分辨率">
                  {(capability?.resolutions || []).map((r) => (
                    <button
                      key={r}
                      type="button"
                      role="radio"
                      aria-checked={
                        resolution === r || r === 'auto' || capability!.resolutions.length === 1
                      }
                      disabled={r === 'auto' || capability!.resolutions.length === 1}
                      className={
                        'chip ' +
                        (resolution === r || capability!.resolutions.length === 1 ? 'on' : '')
                      }
                      onClick={() => setResolution(r as Resolution)}
                    >
                      {r === 'auto' ? '跟随源' : r.toUpperCase()}
                    </button>
                  ))}
                  {!capability && <span className="muted">配置模型后可选</span>}
                </div>
              </div>
              <label className="setting-block">
                <span className="setting-label">
                  <span>
                    <Ratio size={15} />
                    画面比例
                  </span>
                </span>
                <select
                  aria-label="画面比例"
                  disabled={mode === 'video' || ratioOptions.length <= 1}
                  value={mode === 'video' ? 'source' : ratio}
                  onChange={(e) => setRatio(e.target.value as GenerationInput['aspectRatio'])}
                >
                  {(mode === 'video' ? ['source'] : ratioOptions).map((value) => (
                    <option key={value} value={value}>
                      {ratioLabel[value] || value}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {mode === 'video' && !isSeedance ? (
              <>
                <label>
                  结构条件
                  <select
                    value={preprocessor}
                    onChange={(e) =>
                      setPreprocessor(e.target.value as GenerationInput['preprocessor'])
                    }
                  >
                    <option value="depth">深度 · 保持场景结构</option>
                    <option value="pose">姿态 · 保持人物动作</option>
                    <option value="canny">边缘 · 保持画面轮廓</option>
                  </select>
                </label>
                <label>
                  结构保持强度 <span className="muted">{strength.toFixed(1)}</span>
                  <input
                    type="range"
                    min="0.1"
                    max="1"
                    step="0.1"
                    value={strength}
                    onChange={(e) => setStrength(Number(e.target.value))}
                  />
                </label>
                <p className="help-text">
                  多段会按顺序接成一条源视频再重绘；比例跟随参考视频，默认 25 fps。
                </p>
              </>
            ) : (
              <div className="model-spec">
                <span>{health?.providerLabel || '视频服务'}</span>
                <span title={selectedModel}>{selectedModel || '未选择模型'}</span>
                <span>{capability?.frameRates.join(' / ') || '—'} fps</span>
                {isSeedance && mode === 'video' && <span>画面比例跟随参考视频</span>}
                {isSeedance &&
                  mode === 'image' &&
                  capability?.version === '2.5' &&
                  role !== 'reference' && <span>2.5 首帧/首尾帧自动匹配参考图比例</span>}
              </div>
            )}
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
              />
              <span>
                我拥有素材使用权，同意将提示词和所选素材发送至
                {health?.provider === 'seedance' ? ' Zomio 网关及火山方舟' : ' fal'}处理，并预占 1
                次生成配额。
              </span>
            </label>
            {!ready && (
              <div className="notice">
                <ShieldCheck size={17} />
                <span>
                  {relayMissing
                    ? health?.videoInputNotice
                    : health?.provider === 'seedance' && mode === 'video' && !capability
                      ? '所选模型不支持参考视频，请在上方「视频模型」下拉里换成 Seedance 2.0 或 2.5。'
                      : !health?.configured
                        ? '尚未配置视频服务凭据，请先填写密钥。'
                        : !capability
                          ? '请在视频服务配置中选择账号可用的模型。'
                          : '生成已关闭或暂停，请管理员开启。'}
                  {onConfigure && !relayMissing ? (
                    <button className="text-button" onClick={onConfigure}>
                      配置视频服务密钥 →
                    </button>
                  ) : !onConfigure ? (
                    <small>请联系管理员配置视频服务和分配配额。</small>
                  ) : null}
                </span>
              </div>
            )}
            {availableQuota <= 0 && (
              <div className="notice warning">
                <span>
                  当前可用生成配额为 0。本站配额与供应商余额独立，配置密钥后还需管理员分配配额。
                </span>
              </div>
            )}
            {unknown && (
              <div className="notice warning">
                有待确认的提交。刷新不会创建新编号；核对时仅重发原始请求，不使用当前修改的参数。
                <button className="text-button" disabled={busy} onClick={() => void submit(true)}>
                  用原始编号核对提交（不会重复创建任务）
                </button>
              </div>
            )}
            <button
              className="primary generate-button"
              disabled={
                !ready ||
                availableQuota <= 0 ||
                busy ||
                !consent ||
                drafts[mode].trim().length < 5 ||
                !imagesOk ||
                unknown
              }
              onClick={() => void submit()}
            >
              <Sparkles size={18} />
              {busy ? '正在提交…' : activeTask ? '再生成一条' : '生成视频'}
            </button>
            <p className="submission-note">
              {isSeedance
                ? `本次：${seconds} 秒 · ${resolution.toUpperCase()} · ${mode === 'video' ? '跟随参考视频' : ratioLabel[ratio] || ratio}。5 秒 720p 通常 2–3 分钟出片，长时长与高分辨率更久。`
                : '单次生成是短镜头；长片请在编辑器中编排。'}
              排队中的任务可取消，运行中的任务取消后供应商仍可能计费。
            </p>
          </div>
        </section>
        <section className="preview-panel monitor">
          <div className="preview-heading">
            <span className="monitor-title">
              <span className={'live-dot ' + (activeTask ? 'rec' : '')} />
              {activeTask ? '正在生成' : latest ? '最近一条' : '监视器'}
            </span>
            <span className="monitor-meta">
              {latest && !activeTask
                ? `${latest.width} × ${latest.height} · ${latest.duration.toFixed(1)} 秒`
                : `${mode === 'video' ? '跟随参考视频' : ratioLabel[ratio] || ratio}${
                    capability?.resolutions[0] !== 'auto' ? ' · ' + resolution.toUpperCase() : ''
                  } · ${seconds} 秒`}
            </span>
          </div>
          <div className="generation-preview">
            <div
              className={
                'monitor-frame ' +
                ((
                  latest && !activeTask
                    ? latest.height > latest.width
                    : ratio === '9:16' || ratio === '3:4'
                )
                  ? 'tall'
                  : '')
              }
              style={{
                // Playing a result: frame follows the real video; otherwise preview the chosen ratio.
                aspectRatio:
                  latest && !activeTask && latest.width && latest.height
                    ? `${latest.width} / ${latest.height}`
                    : ratio === 'adaptive' || mode === 'video'
                      ? '16 / 9'
                      : ratio.replace(':', ' / '),
              }}
            >
              {latest && !activeTask ? (
                <video key={latest.id} src={mediaUrl(latest.id)} controls preload="metadata" />
              ) : (
                <div className="monitor-empty">
                  <span className="safe-area" aria-hidden="true" />
                  <span className="frame-ratio">{ratioLabel[ratio] || ratio}</span>
                  {!activeTask && (
                    <p>
                      还没有生成的视频。
                      <br />
                      写好提示词、选好参数后点「生成视频」，成片会在这里播放。
                    </p>
                  )}
                </div>
              )}
              {activeTask && (
                <div className="preview-progress" role="status">
                  <span className="spinner" />
                  <strong>
                    {activeTask.status === 'queued' ? '排队中' : '正在生成'} · {activeTask.progress}
                    %
                  </strong>
                  <div className="progress-track">
                    <i style={{ width: Math.max(4, activeTask.progress) + '%' }} />
                  </div>
                  <small>可以离开此页，完成后会自动出现在这里和「我的作品」。</small>
                </div>
              )}
            </div>
          </div>
          <div className="preview-caption">
            <div>
              <span className="frame-icon">
                <Film size={18} />
              </span>
              <div>
                <strong>{latest ? latest.name : '提示词怎么写'}</strong>
                <small>
                  {latest
                    ? `${latest.width} × ${latest.height} · ${latest.duration.toFixed(1)} 秒`
                    : '按「主体、动作、场景、镜头、光线」写，比堆形容词更容易出好画面。'}
                </small>
              </div>
            </div>
            {latest && (
              <button className="secondary small" onClick={onEditor}>
                放进编辑器 <ArrowUpRight size={15} />
              </button>
            )}
          </div>
        </section>
      </div>
      <TaskList tasks={tasks} notify={notify} refresh={onRefresh} />
    </section>
  );
}
