'use client';
import { useEffect, useRef, useState } from 'react';
import {
  Volume2,
  VolumeX,
  Layers,
  Music2,
  Type,
  ChevronUp,
  ChevronDown,
  Lock,
  Unlock,
  Trash2,
} from 'lucide-react';
import type { TimelineProject, Asset, Clip, Track } from '@/shared/types';
import { duration } from '@/shared/timeline';
import {
  snapPoints,
  snapTo,
  trimStart,
  trimEnd,
  rulerStep,
  rulerLabel,
  kindFor,
  MIN_CLIP,
} from '@/shared/edit';
import { MAX_DURATION } from '@/shared/timeline';
export const ASSET_DRAG = 'application/x-zomio-asset';
const LABEL_W = 196;
const ROW_H: Record<Track['kind'], number> = { visual: 64, audio: 52, subtitle: 40 };
type Drag =
  | { mode: 'move'; x: number; y: number; ids: string[]; starts: Map<string, number>; moved: boolean }
  | { mode: 'trim-start' | 'trim-end'; x: number; id: string; orig: Clip; moved: boolean };
interface Props {
  project: TimelineProject;
  assets: Asset[];
  time: number;
  selected: Set<string>;
  zoom: number;
  snapping: boolean;
  onSeek: (t: number) => void;
  onSelect: (ids: Set<string>) => void;
  onChange: (p: TimelineProject) => void;
  onDropAsset: (assetId: string, trackId: string | null, start: number) => void;
  onRemoveTrack: (trackId: string) => void;
}
/** Thumbnails for visual clips: the strip covers the whole source, shown at the clip's range. */
function ClipStrip({ clip, asset, zoom }: { clip: Clip; asset: Asset; zoom: number }) {
  if (asset.kind === 'image')
    return <span className="clip-thumbs still" style={{ backgroundImage: `url(/api/assets/${asset.id}/strip)` }} />;
  const speed = clip.speed ?? 1;
  const full = (asset.duration / speed) * zoom; // px width of the whole source at this speed
  return (
    <span
      className="clip-thumbs"
      style={{
        backgroundImage: `url(/api/assets/${asset.id}/strip)`,
        backgroundSize: `${full}px 100%`,
        backgroundPosition: `${-(clip.inPoint / speed) * zoom}px 0`,
      }}
    />
  );
}
const waveCache = new Map<string, Promise<number[]>>();
function useWave(asset?: Asset) {
  const [peaks, setPeaks] = useState<number[] | null>(null);
  useEffect(() => {
    if (!asset?.has_audio) return;
    let alive = true;
    let p = waveCache.get(asset.id);
    if (!p) {
      p = fetch(`/api/assets/${asset.id}/waveform`, { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : { peaks: [] }))
        .then((j) => j.peaks as number[])
        .catch(() => []);
      waveCache.set(asset.id, p);
    }
    void p.then((v) => alive && setPeaks(v));
    return () => {
      alive = false;
    };
  }, [asset?.id, asset?.has_audio]);
  return peaks;
}
function ClipWave({ clip, asset, width, height }: { clip: Clip; asset: Asset; width: number; height: number }) {
  const peaks = useWave(asset);
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv || !peaks?.length) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.min(8000, Math.round(width)));
    cv.width = w * dpr;
    cv.height = height * dpr;
    const ctx = cv.getContext('2d')!;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, height);
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    const speed = clip.speed ?? 1;
    const from = clip.inPoint / asset.duration;
    const to = Math.min(1, (clip.inPoint + clip.duration * speed) / asset.duration);
    const mid = height / 2;
    for (let x = 0; x < w; x += 2) {
      const i = Math.floor((from + ((to - from) * x) / w) * peaks.length);
      const v = ((peaks[Math.min(peaks.length - 1, i)] || 0) / 255) * clip.volume;
      const hgt = Math.max(1, v * (height - 6));
      ctx.fillRect(x, mid - hgt / 2, 1.4, hgt);
    }
  }, [peaks, width, height, clip.inPoint, clip.duration, clip.speed, clip.volume, asset.duration]);
  return <canvas ref={ref} className="clip-wave" style={{ width, height }} aria-hidden="true" />;
}
export default function Timeline({
  project,
  assets,
  time,
  selected,
  zoom,
  snapping,
  onSeek,
  onSelect,
  onChange,
  onDropAsset,
  onRemoveTrack,
}: Props) {
  const drag = useRef<Drag | null>(null);
  const [ghost, setGhost] = useState<{ ids: Set<string>; dx: number; dy: number } | null>(null);
  const [trim, setTrim] = useState<Clip | null>(null);
  const [dropAt, setDropAt] = useState<{ trackId: string | null; start: number } | null>(null);
  const [guide, setGuide] = useState<number | null>(null);
  const lanes = useRef<HTMLDivElement>(null);
  const length = duration(project);
  const width = Math.max(900, (Math.max(length, 30) + 20) * zoom);
  const byId = (id?: string) => assets.find((a) => a.id === id);
  // Label column is 168px (120px on narrow screens); measure it so clicks map exactly.
  const labelW = () =>
    lanes.current?.querySelector<HTMLElement>('.track-label')?.offsetWidth || LABEL_W;
  const toTime = (clientX: number) => {
    const box = lanes.current!.getBoundingClientRect();
    return Math.max(0, (clientX - box.left - labelW()) / zoom);
  };
  /** Track row under a client Y, or null for the empty area below the tracks. */
  const trackAt = (clientY: number): Track | null => {
    const rows = lanes.current?.querySelectorAll<HTMLElement>('[data-track]') || [];
    for (const r of rows) {
      const b = r.getBoundingClientRect();
      if (clientY >= b.top && clientY < b.bottom) return project.tracks.find((t) => t.id === r.dataset.track) || null;
    }
    return null;
  };
  function begin(e: React.PointerEvent, c: Clip, mode: Drag['mode']) {
    e.stopPropagation();
    if (e.button !== 0) return;
    const t = project.tracks.find((t) => t.id === c.trackId);
    if (t?.locked) return;
    let ids = selected;
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      ids = new Set(selected);
      ids.has(c.id) ? ids.delete(c.id) : ids.add(c.id);
      onSelect(ids);
      return;
    }
    if (!selected.has(c.id)) {
      ids = new Set([c.id]);
      onSelect(ids);
    }
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current =
      mode === 'move'
        ? {
            mode,
            x: e.clientX,
            y: e.clientY,
            ids: [...ids],
            starts: new Map(project.clips.filter((x) => ids.has(x.id)).map((x) => [x.id, x.start])),
            moved: false,
          }
        : { mode, x: e.clientX, id: c.id, orig: c, moved: false };
  }
  function move(e: React.PointerEvent) {
    const d = drag.current;
    if (!d) return;
    const dxPx = e.clientX - d.x;
    if (!d.moved && Math.abs(dxPx) < 3 && (d.mode !== 'move' || Math.abs(e.clientY - d.y) < 3)) return;
    d.moved = true;
    if (d.mode === 'move') {
      // Snap the group's leading edge (or trailing edge, whichever is closer to a target).
      const moving = project.clips.filter((c) => d.starts.has(c.id));
      const first = Math.min(...moving.map((c) => d.starts.get(c.id)!));
      const last = Math.max(...moving.map((c) => d.starts.get(c.id)! + c.duration));
      let dt = dxPx / zoom;
      dt = Math.max(-first, Math.min(MAX_DURATION - last, dt));
      let g: number | null = null;
      if (snapping) {
        const pts = snapPoints(project, new Set(d.ids), time);
        const a = snapTo(first + dt, pts, zoom);
        const b = snapTo(last + dt, pts, zoom);
        if (a !== first + dt) (dt = a - first), (g = a);
        else if (b !== last + dt) (dt = b - last), (g = b);
      }
      setGuide(g);
      setGhost({ ids: new Set(d.ids), dx: dt * zoom, dy: e.clientY - d.y });
    } else {
      const a = byId(d.orig.assetId);
      let t = (d.mode === 'trim-start' ? d.orig.start : d.orig.start + d.orig.duration) + dxPx / zoom;
      let g: number | null = null;
      if (snapping) {
        const s = snapTo(t, snapPoints(project, new Set([d.id]), time), zoom);
        if (s !== t) (t = s), (g = s);
      }
      setGuide(g);
      setTrim(d.mode === 'trim-start' ? trimStart(d.orig, t, a) : trimEnd(d.orig, t, a));
    }
  }
  function end(e: React.PointerEvent) {
    const d = drag.current;
    drag.current = null;
    setGuide(null);
    if (!d || !d.moved) {
      setGhost(null);
      setTrim(null);
      return;
    }
    if (d.mode === 'move' && ghost) {
      const dt = ghost.dx / zoom;
      // Single clip dragged onto another compatible track moves there.
      const target = d.ids.length === 1 ? trackAt(e.clientY) : null;
      const clip = project.clips.find((c) => c.id === d.ids[0])!;
      const fromTrack = project.tracks.find((t) => t.id === clip.trackId)!;
      const okTarget = target && !target.locked && target.kind === fromTrack.kind ? target.id : null;
      onChange({
        ...project,
        clips: project.clips.map((c) =>
          d.starts.has(c.id)
            ? {
                ...c,
                start: Math.round(Math.max(0, d.starts.get(c.id)! + dt) * 1000) / 1000,
                trackId: okTarget && d.ids.length === 1 ? okTarget : c.trackId,
              }
            : c,
        ),
      });
    } else if (d.mode !== 'move' && trim) {
      onChange({ ...project, clips: project.clips.map((c) => (c.id === trim.id ? trim : c)) });
    }
    setGhost(null);
    setTrim(null);
  }
  function setTrack(id: string, patch: Partial<Track>) {
    onChange({ ...project, tracks: project.tracks.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
  }
  function reorder(i: number, delta: number) {
    const tracks = [...project.tracks];
    const j = i + delta;
    if (j < 0 || j >= tracks.length) return;
    [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
    onChange({ ...project, tracks });
  }
  const step = rulerStep(zoom);
  const ticks = Array.from({ length: Math.ceil(width / zoom / step) + 1 }, (_, i) => i * step);
  function dragOver(e: React.DragEvent) {
    if (!e.dataTransfer.types.includes(ASSET_DRAG)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const t = trackAt(e.clientY);
    let start = toTime(e.clientX);
    if (snapping) start = snapTo(start, snapPoints(project, new Set(), time), zoom);
    setDropAt({ trackId: t && !t.locked ? t.id : null, start });
  }
  function drop(e: React.DragEvent) {
    const id = e.dataTransfer.getData(ASSET_DRAG);
    setDropAt(null);
    if (!id) return;
    e.preventDefault();
    const t = trackAt(e.clientY);
    const a = byId(id);
    let start = toTime(e.clientX);
    if (snapping) start = snapTo(start, snapPoints(project, new Set(), time), zoom);
    // Wrong kind of track (e.g. music onto a picture track) → nearest matching track.
    const ok = t && !t.locked && a && t.kind === kindFor(a) ? t.id : null;
    onDropAsset(id, ok, start);
  }
  return (
    <div
      className="timeline-scroll"
      onDragOver={dragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropAt(null);
      }}
      onDrop={drop}
    >
      <div className="timeline-inner" ref={lanes} style={{ width: width + LABEL_W }}>
        <div className="timeline-ruler">
          <div className="track-label ruler-label">
            <span>{rulerLabel(Math.round(time * 10) / 10)}</span>
          </div>
          <div
            className="ruler-lane"
            style={{ width }}
            onPointerDown={(e) => {
              onSeek(toTime(e.clientX));
              const el = e.currentTarget;
              el.setPointerCapture(e.pointerId);
              const scrub = (ev: PointerEvent) => onSeek(toTime(ev.clientX));
              const stop = () => {
                el.removeEventListener('pointermove', scrub);
                el.removeEventListener('pointerup', stop);
              };
              el.addEventListener('pointermove', scrub);
              el.addEventListener('pointerup', stop);
            }}
          >
            {ticks.map((t) => (
              <span key={t} style={{ left: t * zoom }}>
                {rulerLabel(t)}
              </span>
            ))}
          </div>
        </div>
        {project.tracks.map((track, index) => (
          <div
            className={'timeline-track ' + track.kind + (track.locked ? ' locked' : '')}
            key={track.id}
            data-track={track.id}
            style={{ height: ROW_H[track.kind] }}
          >
            <div className="track-label">
              {track.kind === 'visual' ? <Layers size={14} /> : track.kind === 'audio' ? <Music2 size={14} /> : <Type size={14} />}
              <span title={track.name}>{track.name}</span>
              <div className="track-buttons">
                {track.kind !== 'subtitle' && (
                  <button
                    aria-label={(track.muted ? '取消静音 ' : '静音 ') + track.name}
                    title={track.muted ? '取消静音' : '静音'}
                    className={track.muted ? 'on' : ''}
                    onClick={() => setTrack(track.id, { muted: !track.muted })}
                  >
                    {track.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                  </button>
                )}
                <button
                  aria-label={(track.locked ? '解锁 ' : '锁定 ') + track.name}
                  title={track.locked ? '解锁轨道' : '锁定轨道（防止误拖动）'}
                  className={track.locked ? 'on' : ''}
                  onClick={() => setTrack(track.id, { locked: !track.locked })}
                >
                  {track.locked ? <Lock size={12} /> : <Unlock size={12} />}
                </button>
                <span className="track-order">
                  <button aria-label="轨道上移" disabled={index === 0} onClick={() => reorder(index, -1)}>
                    <ChevronUp size={11} />
                  </button>
                  <button
                    aria-label="轨道下移"
                    disabled={index === project.tracks.length - 1}
                    onClick={() => reorder(index, 1)}
                  >
                    <ChevronDown size={11} />
                  </button>
                </span>
                <button
                  aria-label={'删除轨道 ' + track.name}
                  title="删除轨道"
                  onClick={() => onRemoveTrack(track.id)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
            <div
              className="track-lane"
              style={{ width, backgroundSize: `${step * zoom}px 100%` }}
              onPointerDown={(e) => {
                if (e.target !== e.currentTarget) return;
                onSelect(new Set());
                onSeek(toTime(e.clientX));
              }}
            >
              {dropAt?.trackId === track.id && <span className="drop-marker" style={{ left: dropAt.start * zoom }} />}
              {project.clips
                .filter((c) => c.trackId === track.id)
                .map((orig) => {
                  const c = trim?.id === orig.id ? trim : orig;
                  const a = byId(c.assetId);
                  const isSel = selected.has(c.id);
                  const moving = ghost?.ids.has(c.id);
                  const w = Math.max(6, c.duration * zoom);
                  const speed = c.speed ?? 1;
                  return (
                    <div
                      key={c.id}
                      role="button"
                      tabIndex={0}
                      data-testid="timeline-clip"
                      aria-label={(track.kind === 'subtitle' ? c.text : a?.name || '素材缺失') + `，${c.duration.toFixed(1)} 秒`}
                      aria-pressed={isSel}
                      className={
                        'timeline-clip ' +
                        track.kind +
                        (isSel ? ' selected' : '') +
                        (moving ? ' dragging' : '') +
                        (!a && track.kind !== 'subtitle' ? ' missing' : '')
                      }
                      style={{
                        left: c.start * zoom,
                        width: w,
                        transform: moving ? `translate(${ghost!.dx}px, ${ghost!.dy}px)` : undefined,
                      }}
                      onPointerDown={(e) => begin(e, orig, 'move')}
                      onPointerMove={move}
                      onPointerUp={end}
                      onPointerCancel={() => {
                        drag.current = null;
                        setGhost(null);
                        setTrim(null);
                        setGuide(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelect(new Set([c.id]));
                        }
                      }}
                    >
                      {a && a.kind !== 'audio' && track.kind === 'visual' && <ClipStrip clip={c} asset={a} zoom={zoom} />}
                      {a?.has_audio && (track.kind === 'audio' || a.kind === 'audio') && (
                        <ClipWave clip={c} asset={a} width={w} height={ROW_H[track.kind] - 12} />
                      )}
                      <span className="clip-title">
                        {track.kind === 'subtitle' ? c.text : a?.name || '素材已删除'}
                      </span>
                      <span className="clip-meta">
                        {speed !== 1 && <em>{speed}×</em>}
                        {c.duration.toFixed(1)}s
                      </span>
                      {(c.fadeIn > 0 || c.transition !== 'cut') && <span className="clip-fade in" style={{ width: Math.min(w / 2, Math.max(c.fadeIn, c.transition !== 'cut' ? 0.4 : 0) * zoom) }} />}
                      {c.fadeOut > 0 && <span className="clip-fade out" style={{ width: Math.min(w / 2, c.fadeOut * zoom) }} />}
                      {!track.locked && w > 14 && (
                        <>
                          <span
                            className="trim-handle start"
                            title="拖动裁剪开头"
                            onPointerDown={(e) => begin(e, orig, 'trim-start')}
                            onPointerMove={move}
                            onPointerUp={end}
                          />
                          <span
                            className="trim-handle end"
                            title="拖动裁剪结尾"
                            onPointerDown={(e) => begin(e, orig, 'trim-end')}
                            onPointerMove={move}
                            onPointerUp={end}
                          />
                        </>
                      )}
                    </div>
                  );
                })}
            </div>
          </div>
        ))}
        <div className={'track-drop-new' + (dropAt && dropAt.trackId === null ? ' active' : '')}>
          <div className="track-label" />
          <div className="track-lane" style={{ width }}>
            {dropAt && dropAt.trackId === null ? '松开鼠标：放到新轨道 / 对应类型的轨道末尾' : '把素材拖到上面的轨道，或拖到这里新建轨道'}
          </div>
        </div>
        {guide !== null && <div className="snap-guide" style={{ left: labelW() + guide * zoom }} />}
        <div className="playhead" style={{ left: labelW() + time * zoom }}>
          <i />
        </div>
      </div>
    </div>
  );
}
export { LABEL_W, MIN_CLIP };
