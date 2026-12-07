'use client';
// Source monitor: watch a library clip, mark in / out (I / O), then add just that range.
import { useEffect, useRef, useState } from 'react';
import { X, ArrowLeftToLine, ArrowRightToLine, Plus, CornerDownRight, Play, Pause } from 'lucide-react';
import type { Asset } from '@/shared/types';
import { timecode } from '@/shared/timeline';
import { mediaUrl } from './client';
type Range = { inPoint: number; outPoint: number };
export default function SourceViewer({
  asset,
  onClose,
  onAdd,
  onInsertAtPlayhead,
}: {
  asset: Asset;
  onClose: () => void;
  onAdd: (r: Range) => void;
  onInsertAtPlayhead: (r: Range) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const media = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [range, setRange] = useState<Range>({ inPoint: 0, outPoint: asset.duration });
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  const len = Math.max(0.1, range.outPoint - range.inPoint);
  const markIn = () => setRange((r) => ({ inPoint: Math.min(t, r.outPoint - 0.1), outPoint: r.outPoint }));
  const markOut = () => setRange((r) => ({ inPoint: r.inPoint, outPoint: Math.max(t, r.inPoint + 0.1) }));
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if ((e.target as HTMLElement).matches('input,textarea,select')) return;
      const k = e.key.toLowerCase();
      if (k === 'i') markIn();
      else if (k === 'o') markOut();
      else if (e.code === 'Space') {
        e.preventDefault();
        const m = media.current;
        if (m) m.paused ? void m.play() : m.pause();
      } else if (e.key === 'Enter') onAdd(range);
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const seek = (v: number) => {
    if (media.current) media.current.currentTime = v;
    setT(v);
  };
  const pct = (v: number) => (v / asset.duration) * 100 + '%';
  return (
    <dialog
      ref={dialog}
      className="source-viewer"
      aria-labelledby="source-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="panel-heading">
        <h2 id="source-title" title={asset.name}>
          {asset.name}
        </h2>
        <button className="icon-button" aria-label="关闭预览" onClick={onClose}>
          <X size={18} />
        </button>
      </div>
      <div className="source-media">
        {asset.kind === 'audio' ? (
          <audio
            ref={media}
            src={mediaUrl(asset.id)}
            onTimeUpdate={(e) => setT(e.currentTarget.currentTime)}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
          />
        ) : (
          <video
            ref={media}
            src={mediaUrl(asset.id)}
            playsInline
            onTimeUpdate={(e) => setT(e.currentTarget.currentTime)}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onClick={(e) => (e.currentTarget.paused ? void e.currentTarget.play() : e.currentTarget.pause())}
          />
        )}
        {asset.kind === 'audio' && <p className="source-audio-label">音频素材 · 用下面的进度条试听</p>}
      </div>
      <div className="source-scrub">
        <span className="source-range" style={{ left: pct(range.inPoint), width: pct(len) }} />
        <input
          aria-label="素材播放位置"
          type="range"
          min={0}
          max={asset.duration}
          step={0.01}
          value={t}
          onChange={(e) => seek(Number(e.target.value))}
        />
      </div>
      <div className="source-controls">
        <button
          className="icon-button"
          aria-label={playing ? '暂停' : '播放'}
          onClick={() => {
            const m = media.current;
            if (m) m.paused ? void m.play() : m.pause();
          }}
        >
          {playing ? <Pause size={17} /> : <Play size={17} />}
        </button>
        <span className="tc">
          {timecode(t)} <small>/ {timecode(asset.duration)}</small>
        </span>
        <button className="secondary small" title="把当前位置设为入点（I）" onClick={markIn}>
          <ArrowLeftToLine size={14} />
          入点 {timecode(range.inPoint)}
        </button>
        <button className="secondary small" title="把当前位置设为出点（O）" onClick={markOut}>
          <ArrowRightToLine size={14} />
          出点 {timecode(range.outPoint)}
        </button>
        <span className="source-len">选中 {len.toFixed(1)} 秒</span>
      </div>
      <div className="source-actions">
        <button
          className="text-button"
          onClick={() => setRange({ inPoint: 0, outPoint: asset.duration })}
          disabled={range.inPoint === 0 && range.outPoint === asset.duration}
        >
          用整段
        </button>
        <button className="secondary" onClick={() => onInsertAtPlayhead(range)}>
          <CornerDownRight size={15} />
          放到播放头位置
        </button>
        <button className="primary" onClick={() => onAdd(range)}>
          <Plus size={15} />
          加到轨道末尾（Enter）
        </button>
      </div>
    </dialog>
  );
}
