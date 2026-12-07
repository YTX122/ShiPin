'use client';
import { useState, useRef, useEffect, useCallback } from 'react';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  StepBack,
  StepForward,
  Undo2,
  Redo2,
  Scissors,
  Trash2,
  Copy,
  ClipboardPaste,
  Plus,
  Upload,
  Download,
  Type,
  Music2,
  Film,
  ZoomIn,
  ZoomOut,
  History,
  Check,
  LoaderCircle,
  Save,
  Layers,
  Magnet,
  Search,
  Maximize2,
  Keyboard,
  FoldHorizontal,
  Image as ImageIcon,
} from 'lucide-react';
import type { Asset, Clip, TimelineProject, ProjectRecord, TrackKind, Track } from '@/shared/types';
import {
  duration,
  timecode,
  splitClip,
  parseSrt,
  toSrt,
  MAX_DURATION,
  MAX_DURATION_LABEL,
} from '@/shared/timeline';
import {
  removeClips,
  pasteClips,
  clipFromAsset,
  newClip,
  trackEnd,
  kindFor,
  MIN_CLIP,
} from '@/shared/edit';
import { timelineSchema } from '@/shared/validation';
import { api, mediaUrl } from './client';
import Preview from './Preview';
import Timeline, { ASSET_DRAG } from './Timeline';
import Inspector from './Inspector';
import SourceViewer from './SourceViewer';
interface Props {
  active?: boolean;
  record: ProjectRecord;
  userId: string;
  assets: Asset[];
  onSaved: (p: ProjectRecord) => void;
  onExport: (p: TimelineProject) => Promise<void>;
  onUpload: (f: FileList) => Promise<unknown>;
  notify: (s: string) => void;
  registerSave: (fn: () => Promise<void>) => void;
}
export default function Editor({
  active = true,
  record,
  userId,
  assets,
  onSaved,
  onExport,
  onUpload,
  notify,
  registerSave,
}: Props) {
  const draftKey = `zomio-draft-${userId}-${record.id}`;
  const [p, setP] = useState<TimelineProject>(() => {
    if (typeof window !== 'undefined')
      try {
        const local = JSON.parse(localStorage.getItem(draftKey) || 'null');
        if (local?.baseRevision === record.revision) return timelineSchema.parse(local.timeline);
      } catch {}
    return record.timeline;
  });
  const latest = useRef(p);
  latest.current = p;
  const revision = useRef(record.revision);
  const lastSaved = useRef(JSON.stringify(record.timeline));
  const chain = useRef<Promise<void>>(Promise.resolve());
  const [saveState, setSaveState] = useState('saved');
  const [selected, setSelectedRaw] = useState<Set<string>>(new Set());
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [zoom, setZoom] = useState(24);
  const [snapping, setSnapping] = useState(true);
  const [exporting, setExporting] = useState(false);
  const exportBusy = useRef(false);
  const [libraryFilter, setLibraryFilter] = useState('all');
  const [librarySearch, setLibrarySearch] = useState('');
  const [inspectorTab, setInspectorTab] = useState<'clip' | 'effects' | 'audio'>('clip');
  const [sourceAsset, setSourceAsset] = useState<Asset | null>(null);
  const clipboard = useRef<Clip[]>([]);
  const [versions, setVersions] = useState<
    { id: string; timeline: TimelineProject; created_at: string }[]
  >([]);
  const past = useRef<TimelineProject[]>([]);
  const future = useRef<TimelineProject[]>([]);
  const [historyTick, setHistoryTick] = useState(0);
  const uploadRef = useRef<HTMLInputElement>(null);
  const srtRef = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const timelineBox = useRef<HTMLDivElement>(null);
  const length = duration(p);
  const setSelected = (ids: Set<string>) => setSelectedRaw(ids);
  const selectedClips = p.clips.filter((c) => selected.has(c.id));
  const clip = selectedClips.length === 1 ? selectedClips[0] : undefined;
  const clipAsset = assets.find((a) => a.id === clip?.assetId);
  const clipTrack = clip ? p.tracks.find((t) => t.id === clip.trackId) : undefined;
  const save = useCallback(async () => {
    const next = chain.current
      .catch(() => {})
      .then(async () => {
        const snapshot = latest.current;
        const serialized = JSON.stringify(snapshot);
        if (serialized === lastSaved.current) {
          setSaveState('saved');
          localStorage.removeItem(draftKey);
          return;
        }
        const validation = timelineSchema.safeParse(snapshot);
        if (!validation.success) {
          setSaveState('error');
          throw new Error(validation.error.issues[0].message);
        }
        setSaveState('saving');
        try {
          const result = await api<{ project: ProjectRecord }>('projects/' + record.id, {
            method: 'PUT',
            body: JSON.stringify({ timeline: snapshot, revision: revision.current }),
          });
          revision.current = result.project.revision;
          lastSaved.current = serialized;
          onSaved(result.project);
          if (JSON.stringify(latest.current) === serialized) localStorage.removeItem(draftKey);
          else
            localStorage.setItem(
              draftKey,
              JSON.stringify({ timeline: latest.current, baseRevision: revision.current }),
            );
          setSaveState('saved');
        } catch (e) {
          setSaveState('error');
          throw e;
        }
      });
    chain.current = next;
    return next;
  }, [record.id, draftKey, onSaved]);
  useEffect(() => {
    registerSave(save);
  }, [registerSave, save]);
  useEffect(() => {
    if (JSON.stringify(p) === lastSaved.current) {
      setSaveState('saved');
      localStorage.removeItem(draftKey);
      return;
    }
    setSaveState('unsaved');
    try {
      localStorage.setItem(
        draftKey,
        JSON.stringify({ timeline: p, baseRevision: revision.current }),
      );
    } catch {}
    const t = setTimeout(() => {
      void save().catch((e) => notify('自动保存未完成：' + e.message));
    }, 900);
    return () => clearTimeout(t);
  }, [p, save, draftKey, notify]);
  function change(next: TimelineProject) {
    if (duration(next) > MAX_DURATION + 0.001) {
      notify(`时间线最长 ${MAX_DURATION_LABEL}，这次修改超出了上限，已取消`);
      return;
    }
    past.current = [...past.current.slice(-99), latest.current];
    future.current = [];
    setP(next);
    setHistoryTick((n) => n + 1);
  }
  function updateClip(patch: Partial<Clip>, id = clip?.id) {
    const target = p.clips.find((c) => c.id === id);
    if (!target) return;
    const next = { ...target, ...patch };
    if ('duration' in patch) {
      next.fadeIn = Math.min(next.fadeIn, next.duration);
      next.fadeOut = Math.min(next.fadeOut, next.duration);
    }
    change({ ...p, clips: p.clips.map((c) => (c.id === target.id ? next : c)) });
  }
  function updateTrack(id: string, patch: Partial<Track>) {
    change({ ...p, tracks: p.tracks.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
  }
  function undo() {
    const prev = past.current.pop();
    if (!prev) return;
    future.current.push(p);
    setP(prev);
    setHistoryTick((n) => n + 1);
  }
  function redo() {
    const next = future.current.pop();
    if (!next) return;
    past.current.push(p);
    setP(next);
    setHistoryTick((n) => n + 1);
  }
  const editable = (c: Clip) => !p.tracks.find((t) => t.id === c.trackId)?.locked;
  function remove(ripple = false) {
    const ids = new Set(selectedClips.filter(editable).map((c) => c.id));
    if (!ids.size) return;
    change(removeClips(p, ids, ripple));
    setSelected(new Set());
    if (ripple) notify(`已删除 ${ids.size} 个片段，后面的片段已前移补齐`);
  }
  /** Split every selected clip (or, with nothing selected, every clip) under the playhead. */
  function split() {
    const pool = (selectedClips.length ? selectedClips : p.clips).filter(
      (c) => editable(c) && time > c.start + 0.05 && time < c.start + c.duration - 0.05,
    );
    if (!pool.length) {
      notify('把播放头移到片段中间再分割（按 S）');
      return;
    }
    const ids = new Set(pool.map((c) => c.id));
    const right: string[] = [];
    const clips = p.clips.flatMap((c) => {
      if (!ids.has(c.id)) return [c];
      const halves = splitClip(c, time)!;
      right.push(halves[1].id);
      return halves;
    });
    change({ ...p, clips });
    setSelected(new Set(right));
  }
  function duplicate() {
    if (!selectedClips.length) return;
    const end = Math.max(...selectedClips.map((c) => c.start + c.duration));
    const { project, ids } = pasteClips(p, selectedClips, end);
    change(project);
    setSelected(new Set(ids));
  }
  function copy() {
    clipboard.current = selectedClips.map((c) => ({ ...c }));
    if (clipboard.current.length) notify(`已复制 ${clipboard.current.length} 个片段，按 Ctrl+V 粘贴到播放头位置`);
  }
  function paste() {
    const { project, ids } = pasteClips(p, clipboard.current, time);
    if (!ids.length) return;
    change(project);
    setSelected(new Set(ids));
  }
  function newTrack(kind: TrackKind, tracks = p.tracks): Track {
    return {
      id: crypto.randomUUID(),
      kind,
      name:
        (kind === 'visual' ? '画面' : kind === 'audio' ? '声音' : '字幕') +
        ' ' +
        (tracks.filter((t) => t.kind === kind).length + 1),
      muted: false,
    };
  }
  function addTrack(kind: TrackKind) {
    if (p.tracks.length >= 12) {
      notify('最多 12 条轨道');
      return;
    }
    change({ ...p, tracks: [...p.tracks, newTrack(kind)] });
  }
  function removeTrack(id: string) {
    const t = p.tracks.find((x) => x.id === id);
    if (!t) return;
    if (p.tracks.length <= 1) {
      notify('至少保留一条轨道');
      return;
    }
    const n = p.clips.filter((c) => c.trackId === id).length;
    if (n && !confirm(`删除轨道「${t.name}」和上面的 ${n} 个片段？可以用 Ctrl+Z 撤销。`)) return;
    change({ ...p, tracks: p.tracks.filter((x) => x.id !== id), clips: p.clips.filter((c) => c.trackId !== id) });
  }
  /**
   * Put an asset on the timeline. trackId=null → first matching unlocked track (new one if
   * none). start=null → end of that track. range → only the marked in/out part.
   */
  function addAsset(
    a: Asset,
    trackId: string | null = null,
    start: number | null = null,
    range?: { inPoint: number; outPoint: number },
  ) {
    const kind = kindFor(a);
    let tracks = p.tracks;
    let track = trackId ? tracks.find((t) => t.id === trackId) : tracks.find((t) => t.kind === kind && !t.locked);
    if (!track || track.kind !== kind) {
      if (tracks.length >= 12) {
        notify('最多 12 条轨道，先删掉一条不用的轨道');
        return;
      }
      track = newTrack(kind, tracks);
      tracks = [...tracks, track];
    }
    const at = start ?? trackEnd({ ...p, tracks }, track.id);
    if (at >= MAX_DURATION - MIN_CLIP) {
      notify(`时间线已满 ${MAX_DURATION_LABEL}`);
      return;
    }
    const c = clipFromAsset(a, track.id, at, range);
    if (a.kind !== 'image' && c.duration < (range ? range.outPoint - range.inPoint : a.duration) - 0.01)
      notify(`时间线最长 ${MAX_DURATION_LABEL}，这段素材只放进了前 ${c.duration.toFixed(1)} 秒`);
    change({ ...p, tracks, clips: [...p.clips, c] });
    setSelected(new Set([c.id]));
    setTime(c.start);
  }
  function addSubtitle() {
    let tracks = p.tracks;
    let track = tracks.find((t) => t.kind === 'subtitle' && !t.locked);
    if (!track) {
      if (tracks.length >= 12) return;
      track = newTrack('subtitle', tracks);
      tracks = [...tracks, track];
    }
    const c = newClip({
      trackId: track.id,
      start: Math.min(time, MAX_DURATION - 3),
      duration: 3,
      text: '写下你的字幕',
      style: { outline: 3, position: 'bottom' },
    });
    change({ ...p, tracks, clips: [...p.clips, c] });
    setSelected(new Set([c.id]));
    setInspectorTab('clip');
  }
  function zoomBy(f: number) {
    setZoom((z) => Math.min(400, Math.max(1, Math.round(z * f * 100) / 100)));
  }
  /** Fit the whole timeline into the visible width. */
  function fitZoom() {
    const w = (timelineBox.current?.clientWidth || 1000) - 190;
    setZoom(Math.min(400, Math.max(1, Math.floor((w / Math.max(10, length + 2)) * 100) / 100)));
  }
  useEffect(() => {
    if (!playing) return;
    const start = performance.now();
    const from = time;
    let frame = 0;
    const tick = () => {
      const t = from + (performance.now() - start) / 1000;
      if (t >= length) {
        setTime(length);
        setPlaying(false);
      } else {
        setTime(t);
        frame = requestAnimationFrame(tick);
      }
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, length]);
  useEffect(() => {
    if (!active) setPlaying(false);
  }, [active]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (!active || sourceAsset) return;
      if ((e.target as HTMLElement).matches('input,textarea,select,[contenteditable]')) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      const frame = 1 / p.fps;
      if (mod && k === 'z') {
        e.preventDefault();
        e.shiftKey ? redo() : undo();
      } else if (mod && k === 'y') {
        e.preventDefault();
        redo();
      } else if (mod && k === 'c') copy();
      else if (mod && k === 'v') {
        e.preventDefault();
        paste();
      } else if (mod && k === 'd') {
        e.preventDefault();
        duplicate();
      } else if (mod && k === 'a') {
        e.preventDefault();
        setSelected(new Set(p.clips.map((c) => c.id)));
      } else if (e.code === 'Space') {
        e.preventDefault();
        if (!playing && time >= length) setTime(0);
        setPlaying((v) => !v);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        remove(e.shiftKey);
      } else if (k === 's' && !mod) split();
      else if (k === 'n' && !mod) setSnapping((v) => !v);
      else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPlaying(false);
        setTime((t) => Math.max(0, t - (e.shiftKey ? 1 : frame)));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPlaying(false);
        setTime((t) => Math.min(length, t + (e.shiftKey ? 1 : frame)));
      } else if (e.key === 'Home') setTime(0);
      else if (e.key === 'End') setTime(length);
      else if (e.key === '=' || e.key === '+') zoomBy(1.5);
      else if (e.key === '-') zoomBy(1 / 1.5);
      else if (k === 'z' && !mod) fitZoom();
      else if (e.key === 'Escape') setSelected(new Set());
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  async function exportVideo() {
    if (exportBusy.current) return;
    exportBusy.current = true;
    setExporting(true);
    try {
      await save();
      await onExport(latest.current);
    } catch (e) {
      notify((e as Error).message);
    } finally {
      exportBusy.current = false;
      setExporting(false);
    }
  }
  async function showVersions() {
    try {
      const r = await api<{ versions: typeof versions }>('projects/' + record.id + '/versions');
      setVersions(r.versions);
      dialog.current?.showModal();
    } catch (e) {
      notify((e as Error).message);
    }
  }
  async function saveVersion() {
    try {
      await save();
      await api('projects/' + record.id + '/versions', { method: 'POST' });
      notify('已保存项目版本');
    } catch (e) {
      notify((e as Error).message);
    }
  }
  async function importSrt(file: File) {
    try {
      const track = p.tracks.find((t) => t.kind === 'subtitle');
      if (!track) throw new Error('请先添加一条字幕轨道');
      const clips = parseSrt(await file.text(), track.id);
      change({ ...p, clips: [...p.clips, ...clips] });
    } catch (e) {
      notify((e as Error).message);
    }
  }
  function exportSrt() {
    const blob = new Blob(
      [toSrt(p.clips.filter((c) => p.tracks.find((t) => t.id === c.trackId)?.kind === 'subtitle'))],
      { type: 'text/plain;charset=utf-8' },
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = p.name + '.srt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const visibleAssets = assets.filter(
    (a) =>
      (libraryFilter === 'all' || a.kind === libraryFilter) &&
      a.name.toLowerCase().includes(librarySearch.trim().toLowerCase()),
  );
  const used = new Set(p.clips.map((c) => c.assetId));
  const play = () => {
    if (!length) return;
    if (!playing && time >= length) setTime(0);
    setPlaying(!playing);
  };
  return (
    <div className="editor-page">
      <div className="editor-top">
        <input
          aria-label="作品名称"
          className="project-title"
          value={p.name}
          maxLength={100}
          onChange={(e) => change({ ...p, name: e.target.value })}
        />
        <div className="editor-top-actions">
          <span className={'save-state ' + saveState}>
            {saveState === 'saving' ? (
              <LoaderCircle size={14} className="spin" />
            ) : saveState === 'saved' ? (
              <Check size={14} />
            ) : null}
            {saveState === 'saving'
              ? '正在保存'
              : saveState === 'saved'
                ? '已保存'
                : saveState === 'error'
                  ? '保存失败，草稿仍在本地'
                  : '待保存'}
          </span>
          <button className="secondary small" onClick={() => void saveVersion()}>
            <Save size={15} />
            保存版本
          </button>
          <button className="icon-button" aria-label="历史版本" title="历史版本" onClick={() => void showVersions()}>
            <History size={18} />
          </button>
          <button
            className="primary small"
            disabled={!p.clips.length || exporting}
            onClick={() => void exportVideo()}
          >
            <Download size={16} />
            {exporting ? '提交导出…' : '导出 MP4'}
          </button>
        </div>
      </div>
      <div className="editing-grid">
        <aside className="editor-assets">
          <div className="panel-heading">
            <h3>素材</h3>
            <button
              aria-label="上传编辑素材"
              title="上传素材"
              className="icon-button"
              onClick={() => uploadRef.current?.click()}
            >
              <Upload size={16} />
            </button>
            <input
              ref={uploadRef}
              type="file"
              multiple
              hidden
              accept="video/*,image/*,audio/*"
              onChange={(e) => {
                if (e.target.files) void onUpload(e.target.files);
                e.target.value = '';
              }}
            />
          </div>
          <div className="asset-tools">
            <label className="asset-search">
              <Search size={14} />
              <input
                aria-label="搜索素材"
                placeholder="搜索素材"
                value={librarySearch}
                onChange={(e) => setLibrarySearch(e.target.value)}
              />
            </label>
            <div className="asset-filter" role="tablist" aria-label="筛选编辑素材">
              {(
                [
                  ['all', '全部'],
                  ['video', '视频'],
                  ['image', '图片'],
                  ['audio', '音频'],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={v}
                  role="tab"
                  aria-selected={libraryFilter === v}
                  className={libraryFilter === v ? 'on' : ''}
                  onClick={() => setLibraryFilter(v)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="editor-asset-list">
            {visibleAssets.map((a) => (
              <div
                key={a.id}
                className={'editor-asset' + (used.has(a.id) ? ' used' : '')}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData(ASSET_DRAG, a.id);
                  e.dataTransfer.effectAllowed = 'copy';
                }}
                role="button"
                tabIndex={0}
                aria-label={'添加 ' + a.name + ' 到轨道末尾'}
                title="点击加到轨道末尾，或拖到时间线上的任意位置"
                onClick={() => addAsset(a)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') addAsset(a);
                }}
              >
                <span className="asset-thumb">
                  {a.kind === 'audio' ? (
                    <Music2 size={20} />
                  ) : (
                    <img src={`/api/assets/${a.id}/${a.kind === 'image' ? 'content' : 'strip'}`} alt="" loading="lazy" />
                  )}
                  {a.kind !== 'image' && <small>{timecode(a.duration).slice(0, 5)}</small>}
                </span>
                <div>
                  <strong title={a.name}>{a.name}</strong>
                  <small>
                    {a.kind === 'image' ? '图片' : a.kind === 'audio' ? '音频' : `${a.width}×${a.height}`}
                    {used.has(a.id) && ' · 已使用'}
                  </small>
                </div>
                <span className="asset-actions">
                  {a.kind !== 'image' && (
                    <button
                      aria-label={'预览 ' + a.name}
                      title="预览，标记入点出点后只加入选中的一段"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSourceAsset(a);
                      }}
                    >
                      <Maximize2 size={13} />
                    </button>
                  )}
                  <span className="asset-add" aria-hidden="true">
                    <Plus size={14} />
                  </span>
                </span>
              </div>
            ))}
            {!assets.length && (
              <p className="editor-assets-empty">上传视频、图片或音乐，然后拖到下方时间线。</p>
            )}
            {!!assets.length && !visibleAssets.length && <p className="editor-assets-empty">没有符合条件的素材。</p>}
          </div>
          <button className="secondary small" title="在播放头位置加一条 3 秒字幕" onClick={addSubtitle}>
            <Type size={15} />
            添加字幕
          </button>
        </aside>
        <section className="preview-section">
          <div className="preview-project-settings">
            <select
              aria-label="导出画面比例"
              value={p.aspectRatio}
              onChange={(e) => change({ ...p, aspectRatio: e.target.value as TimelineProject['aspectRatio'] })}
            >
              <option value="16:9">16:9 横屏</option>
              <option value="9:16">9:16 竖屏</option>
              <option value="1:1">1:1 方形</option>
            </select>
            <select
              aria-label="导出分辨率"
              value={p.resolution}
              onChange={(e) => change({ ...p, resolution: e.target.value as TimelineProject['resolution'] })}
            >
              <option value="1080p">1080p</option>
              <option value="720p">720p</option>
            </select>
            <select
              aria-label="导出帧率"
              value={p.fps}
              onChange={(e) => change({ ...p, fps: Number(e.target.value) as 25 | 30 })}
            >
              <option value={25}>25 fps</option>
              <option value={30}>30 fps</option>
            </select>
          </div>
          <Preview
            project={p}
            assets={assets}
            time={time}
            playing={playing}
            selected={clip?.id}
            onMove={(id, x, y) => updateClip({ x, y }, id)}
          />
          <div className="playback-controls">
            <span className="tc">
              {timecode(time)} <small>/ {timecode(length)}</small>
            </span>
            <div>
              <button className="icon-button" aria-label="返回开头" title="开头（Home）" onClick={() => { setTime(0); setPlaying(false); }}>
                <SkipBack size={17} />
              </button>
              <button className="icon-button" aria-label="上一帧" title="上一帧（←）" onClick={() => { setPlaying(false); setTime((t) => Math.max(0, t - 1 / p.fps)); }}>
                <StepBack size={17} />
              </button>
              <button className="play-button" aria-label={playing ? '暂停预览' : '播放预览'} title="播放 / 暂停（空格）" disabled={!length} onClick={play}>
                {playing ? <Pause size={18} /> : <Play size={18} />}
              </button>
              <button className="icon-button" aria-label="下一帧" title="下一帧（→）" onClick={() => { setPlaying(false); setTime((t) => Math.min(length, t + 1 / p.fps)); }}>
                <StepForward size={17} />
              </button>
              <button className="icon-button" aria-label="跳到结尾" title="结尾（End）" onClick={() => { setTime(length); setPlaying(false); }}>
                <SkipForward size={17} />
              </button>
            </div>
            <span className="preview-label">
              {p.resolution} · {p.fps} fps
            </span>
          </div>
        </section>
        <Inspector
          project={p}
          clip={clip}
          asset={clipAsset}
          track={clipTrack}
          count={selectedClips.length}
          tab={inspectorTab}
          setTab={setInspectorTab}
          time={time}
          updateClip={updateClip}
          updateTrack={updateTrack}
          change={change}
          onRemove={() => remove(false)}
        />
      </div>
      <div className="timeline-toolbar">
        <div>
          <button className="icon-button" aria-label="撤销" title="撤销（Ctrl+Z）" disabled={!past.current.length} onClick={undo}>
            <Undo2 size={17} />
          </button>
          <button className="icon-button" aria-label="重做" title="重做（Ctrl+Shift+Z）" disabled={!future.current.length} onClick={redo}>
            <Redo2 size={17} />
          </button>
          <span className="toolbar-divider" />
          <button className="tool-button" aria-label="分割片段" title="在播放头处分割（S）" disabled={!length} onClick={split}>
            <Scissors size={16} />
            分割
          </button>
          <button className="tool-button" aria-label="删除片段" title="删除（Delete）" disabled={!selectedClips.length} onClick={() => remove(false)}>
            <Trash2 size={15} />
            删除
          </button>
          <button className="tool-button" aria-label="波纹删除" title="删除并让后面的片段前移（Shift+Delete）" disabled={!selectedClips.length} onClick={() => remove(true)}>
            <FoldHorizontal size={15} />
            波纹删除
          </button>
          <button className="icon-button" aria-label="复制片段" title="复制一份放在后面（Ctrl+D）" disabled={!selectedClips.length} onClick={duplicate}>
            <Copy size={15} />
          </button>
          <button className="icon-button" aria-label="粘贴片段" title="粘贴到播放头（Ctrl+V）" disabled={!clipboard.current.length} onClick={paste}>
            <ClipboardPaste size={15} />
          </button>
          <span className="toolbar-divider" />
          <button
            className={'tool-button' + (snapping ? ' on' : '')}
            aria-pressed={snapping}
            title="吸附到片段边缘和播放头（N）"
            onClick={() => setSnapping((v) => !v)}
          >
            <Magnet size={15} />
            吸附
          </button>
          <select aria-label="添加轨道" value="" onChange={(e) => addTrack(e.target.value as TrackKind)}>
            <option value="">＋ 添加轨道</option>
            <option value="visual">画面轨道</option>
            <option value="audio">声音轨道</option>
            <option value="subtitle">字幕轨道</option>
          </select>
          <button className="text-button" onClick={() => srtRef.current?.click()}>
            导入 SRT
          </button>
          <button className="text-button" onClick={exportSrt}>
            导出 SRT
          </button>
          <input
            ref={srtRef}
            type="file"
            accept=".srt"
            hidden
            onChange={(e) => {
              if (e.target.files?.[0]) void importSrt(e.target.files[0]);
              e.target.value = '';
            }}
          />
        </div>
        <div>
          <button className="icon-button" aria-label="缩小时间线" title="缩小（-）" disabled={zoom <= 1} onClick={() => zoomBy(1 / 1.5)}>
            <ZoomOut size={16} />
          </button>
          <input
            aria-label="时间线缩放"
            className="zoom-slider"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={Math.log(zoom) / Math.log(400)}
            onChange={(e) => setZoom(Math.max(1, Math.round(Math.pow(400, Number(e.target.value)) * 100) / 100))}
          />
          <button className="icon-button" aria-label="放大时间线" title="放大（+）" disabled={zoom >= 400} onClick={() => zoomBy(1.5)}>
            <ZoomIn size={16} />
          </button>
          <button className="text-button" title="整条时间线放进窗口（Z）" onClick={fitZoom}>
            适应
          </button>
        </div>
      </div>
      <div ref={timelineBox}>
        <Timeline
          project={p}
          assets={assets}
          time={time}
          selected={selected}
          zoom={zoom}
          snapping={snapping}
          onSeek={(t) => {
            setPlaying(false);
            setTime(Math.min(Math.max(length, 0), t));
          }}
          onSelect={setSelected}
          onChange={change}
          onDropAsset={(id, trackId, start) => {
            const a = assets.find((x) => x.id === id);
            if (a) addAsset(a, trackId, start);
          }}
          onRemoveTrack={removeTrack}
        />
      </div>
      <div className="timeline-bottom">
        <span>
          <Keyboard size={13} /> 空格 播放 · S 分割 · Delete 删除 · Shift+Delete 波纹删除 · Ctrl+C/V 复制粘贴 · ←→ 逐帧 · N 吸附 · Z 适应
        </span>
        <span>
          {p.tracks.length} 条轨道 · {p.clips.length} 个片段 · {selectedClips.length > 1 && `已选 ${selectedClips.length} 个 · `}最长 {MAX_DURATION_LABEL}
        </span>
      </div>
      {sourceAsset && (
        <SourceViewer
          asset={sourceAsset}
          onClose={() => setSourceAsset(null)}
          onAdd={(range) => {
            addAsset(sourceAsset, null, null, range);
            setSourceAsset(null);
          }}
          onInsertAtPlayhead={(range) => {
            const kind = kindFor(sourceAsset);
            const t = p.tracks.find((x) => x.kind === kind && !x.locked);
            addAsset(sourceAsset, t?.id ?? null, time, range);
            setSourceAsset(null);
          }}
        />
      )}
      <dialog ref={dialog} className="versions-dialog">
        <div className="panel-heading">
          <h2>项目历史版本</h2>
          <button className="text-button" onClick={() => dialog.current?.close()}>
            关闭
          </button>
        </div>
        <p>恢复后会作为当前编辑草稿，可撤销；不会删除现有素材。</p>
        {versions.map((v) => (
          <button
            className="version-row"
            key={v.id}
            onClick={() => {
              change(v.timeline);
              dialog.current?.close();
            }}
          >
            <span>{v.timeline.name}</span>
            <small>{new Date(v.created_at).toLocaleString('zh-CN')}</small>
            <History size={16} />
          </button>
        ))}
        {!versions.length && <p className="muted">还没有版本，点击“保存版本”创建。</p>}
      </dialog>
    </div>
  );
}
