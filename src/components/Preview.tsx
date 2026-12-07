'use client';
import { useEffect, useRef, useState } from 'react';
import { Clapperboard } from 'lucide-react';
import type { TimelineProject, Asset, Clip } from '@/shared/types';
import { clipOpacity } from '@/shared/timeline';
import { mediaUrl } from './client';
/** CSS transform matching the export: offset, scale, rotation and slow zoom / pan. */
function transformFor(c: Clip, t: number) {
  const parts = [`translate(${c.x * 100}%,${c.y * 100}%)`, `scale(${c.scale})`];
  if (c.rotation) parts.push(`rotate(${c.rotation}deg)`);
  const m = c.motion;
  if (m && m !== 'none') {
    const a = c.motionAmount ?? 0.15;
    const prog = Math.min(1, Math.max(0, (t - c.start) / Math.max(0.01, c.duration)));
    const z = m === 'zoom-in' ? 1 + a * prog : m === 'zoom-out' ? 1 + a - a * prog : 1 + a;
    // pan travels the extra width the zoom creates, left→right or right→left
    const span = ((z - 1) / z) * 50;
    const px = m === 'pan-left' ? span * (2 * prog - 1) : m === 'pan-right' ? span * (1 - 2 * prog) : 0;
    parts.push(`scale(${z})`, `translateX(${px}%)`);
  }
  return parts.join(' ');
}
function Media({
  clip,
  asset,
  muted,
  gain,
  audioOnly,
  time,
  playing,
}: {
  clip: Clip;
  asset: Asset;
  muted: boolean;
  gain: number;
  audioOnly: boolean;
  time: number;
  playing: boolean;
}) {
  const ref = useRef<HTMLMediaElement | null>(null);
  const active = time >= clip.start && time < clip.start + clip.duration;
  const speed = clip.speed ?? 1;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const local = Math.max(0, time - clip.start) * speed + clip.inPoint;
    if (active) {
      if (el.playbackRate !== speed) el.playbackRate = speed;
      // Re-sync when drift exceeds ~4 frames, more tolerant at high speed.
      if (Number.isFinite(el.duration) && Math.abs(el.currentTime - local) > 0.16 * Math.max(1, speed))
        el.currentTime = Math.min(local, Math.max(0, el.duration - 0.01));
      el.volume = Math.min(1, Math.max(0, clip.volume * gain * clipOpacity(clip, time)));
      el.muted = muted || clip.muted;
      if (playing) void el.play().catch(() => {});
      else el.pause();
    } else el.pause();
  }, [time, playing, active, clip, muted, gain, speed]);
  const style: React.CSSProperties = {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    objectFit: clip.fit,
    opacity: clipOpacity(clip, time) * (clip.opacity ?? 1),
    transform: transformFor(clip, time),
    display: active ? 'block' : 'none',
    pointerEvents: 'none',
  };
  if (asset.kind === 'image') return <img src={mediaUrl(asset.id)} alt="" style={style} draggable={false} />;
  if (asset.kind === 'audio' || audioOnly)
    return (
      <audio
        ref={(el) => {
          ref.current = el;
        }}
        src={mediaUrl(asset.id)}
        preload="metadata"
      />
    );
  return (
    <video
      ref={(el) => {
        ref.current = el;
      }}
      src={mediaUrl(asset.id)}
      playsInline
      preload="auto"
      style={style}
    />
  );
}
export default function Preview({
  project,
  assets,
  time,
  playing,
  selected,
  onMove,
}: {
  project: TimelineProject;
  assets: Asset[];
  time: number;
  playing: boolean;
  selected?: string;
  onMove?: (id: string, x: number, y: number) => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ width: 550, height: 309 });
  const [drag, setDrag] = useState<{ id: string; x: number; y: number; ox: number; oy: number } | null>(null);
  const [rw, rh] = project.aspectRatio.split(':').map(Number);
  const width = Math.min(bounds.width, (bounds.height * rw) / rh);
  const height = (width * rh) / rw;
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) =>
      setBounds({ width: entry.contentRect.width, height: entry.contentRect.height }),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // Track order = stacking: the first track is the bottom layer, like the export.
  const ordered = project.tracks.flatMap((t) =>
    project.clips
      .filter((c) => c.trackId === t.id)
      .sort((a, b) => a.start - b.start)
      .map((c) => ({ c, t })),
  );
  const sel = project.clips.find((c) => c.id === selected);
  const selTrack = sel && project.tracks.find((t) => t.id === sel.trackId);
  const canDrag =
    !!onMove && !!sel && selTrack?.kind !== 'audio' && !selTrack?.locked && time >= sel.start && time < sel.start + sel.duration;
  const live = drag && sel ? { ...sel, x: drag.x, y: drag.y } : null;
  return (
    <div ref={frame} className="editor-preview-wrap">
      <div
        className={'editor-preview-frame' + (canDrag ? ' can-drag' : '')}
        style={{ aspectRatio: project.aspectRatio.replace(':', '/'), width, height, flex: 'none' }}
        onPointerDown={(e) => {
          if (!canDrag || !sel) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag({ id: sel.id, x: sel.x, y: sel.y, ox: e.clientX, oy: e.clientY });
        }}
        onPointerMove={(e) => {
          if (!drag) return;
          const k = selTrack?.kind === 'subtitle' ? 1 : 1;
          const nx = Math.max(-1, Math.min(1, (sel?.x ?? 0) + ((e.clientX - drag.ox) / width) * k));
          const ny = Math.max(-1, Math.min(1, (sel?.y ?? 0) + ((e.clientY - drag.oy) / height) * k));
          setDrag({ ...drag, x: Math.round(nx * 100) / 100, y: Math.round(ny * 100) / 100 });
        }}
        onPointerUp={() => {
          if (drag && onMove && (drag.x !== sel?.x || drag.y !== sel?.y)) onMove(drag.id, drag.x, drag.y);
          setDrag(null);
        }}
      >
        {!project.clips.length && (
          <div className="preview-empty">
            <Clapperboard size={38} />
            <h3>把素材拖到下方时间线</h3>
            <p>或在左侧素材上点「+」加到轨道末尾</p>
          </div>
        )}
        {ordered
          .filter(({ t }) => t.kind !== 'subtitle')
          .map(({ c, t }) => {
            const a = assets.find((a) => a.id === c.assetId);
            const shown = live && live.id === c.id ? live : c;
            return a ? (
              <Media
                key={c.id}
                clip={shown}
                asset={a}
                muted={t.muted}
                gain={t.volume ?? 1}
                audioOnly={t.kind === 'audio'}
                time={time}
                playing={playing}
              />
            ) : null;
          })}
        {ordered
          .filter(({ t }) => t.kind === 'subtitle')
          .map(({ c }) => {
            const s = live && live.id === c.id ? live : c;
            const st = s.style || {};
            const k = height / 1080;
            const pos = st.position || 'bottom';
            const top = pos === 'top' ? 12 : pos === 'middle' ? 50 : 85;
            return (
              <div
                key={c.id}
                className={'preview-subtitle' + (c.id === selected ? ' selected' : '')}
                style={{
                  left: `${50 + s.x * 100}%`,
                  top: `${top + s.y * 100}%`,
                  fontSize: s.fontSize * k,
                  color: s.color,
                  fontWeight: st.bold ? 700 : 500,
                  opacity: clipOpacity(s, time),
                  WebkitTextStroke: (st.outline ?? 2) ? `${(st.outline ?? 2) * k}px ${st.outlineColor || '#000000'}` : undefined,
                  paintOrder: 'stroke fill',
                  textShadow: 'none',
                  background: st.box
                    ? (st.boxColor || '#000000') +
                      Math.round((st.boxOpacity ?? 0.55) * 255)
                        .toString(16)
                        .padStart(2, '0')
                    : undefined,
                  padding: st.box ? `${6 * k}px ${14 * k}px` : undefined,
                  borderRadius: st.box ? 4 * k : undefined,
                }}
              >
                {s.text}
              </div>
            );
          })}
        {canDrag && !drag && !playing && <span className="preview-drag-hint">拖动画面调整位置</span>}
      </div>
    </div>
  );
}
