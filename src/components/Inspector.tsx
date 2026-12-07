'use client';
import { Layers, Trash2, RotateCcw } from 'lucide-react';
import type { Asset, Clip, Motion, SubtitleStyle, TimelineProject, Track } from '@/shared/types';
import { MAX_DURATION } from '@/shared/timeline';
import { maxDuration, setSpeed, MIN_CLIP } from '@/shared/edit';
type Tab = 'clip' | 'effects' | 'audio';
interface Props {
  project: TimelineProject;
  clip?: Clip;
  asset?: Asset;
  track?: Track;
  count: number;
  tab: Tab;
  setTab: (t: Tab) => void;
  time: number;
  updateClip: (patch: Partial<Clip>) => void;
  updateTrack: (id: string, patch: Partial<Track>) => void;
  change: (p: TimelineProject) => void;
  onRemove: () => void;
}
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MOTIONS: [Motion, string][] = [
  ['none', '无'],
  ['zoom-in', '缓慢推近'],
  ['zoom-out', '缓慢拉远'],
  ['pan-left', '向左平移'],
  ['pan-right', '向右平移'],
];
/** Picture-in-picture presets: scale + offset (fractions of the frame). */
const PLACES: [string, Partial<Clip>][] = [
  ['全屏', { scale: 1, x: 0, y: 0 }],
  ['右上小窗', { scale: 0.35, x: 0.3, y: -0.3 }],
  ['左上小窗', { scale: 0.35, x: -0.3, y: -0.3 }],
  ['右下小窗', { scale: 0.35, x: 0.3, y: 0.3 }],
  ['左下小窗', { scale: 0.35, x: -0.3, y: 0.3 }],
  ['居中缩小', { scale: 0.6, x: 0, y: 0 }],
];
/** Labelled number input with a range slider for quick scrubbing. */
function Slider({
  label,
  value,
  min,
  max,
  step,
  unit = '',
  onChange,
  format,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  onChange: (v: number) => void;
  format?: (v: number) => string;
}) {
  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  return (
    <label className="slider-field">
      <span>
        {label}
        <input
          aria-label={label}
          type="number"
          value={Math.round(value * 1000) / 1000}
          min={min}
          max={max}
          step={step}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isFinite(n)) onChange(clamp(n));
          }}
        />
        {unit && <em>{format ? format(value) : unit}</em>}
      </span>
      <input
        aria-label={label + '滑块'}
        type="range"
        min={min}
        max={max}
        step={step}
        value={clamp(value)}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  );
}
function Chips<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
}) {
  return (
    <div className="field-block">
      <span className="field-label">{label}</span>
      <div className="chip-row" role="radiogroup" aria-label={label}>
        {options.map(([v, text]) => (
          <button
            key={String(v)}
            type="button"
            role="radio"
            aria-checked={value === v}
            className={'chip small' + (value === v ? ' on' : '')}
            onClick={() => onChange(v)}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}
export default function Inspector({
  project,
  clip,
  asset,
  track,
  count,
  tab,
  setTab,
  updateClip,
  updateTrack,
  onRemove,
}: Props) {
  if (!clip)
    return (
      <aside className="clip-inspector">
        <div className="panel-heading">
          <h3>属性</h3>
        </div>
        <div className="inspector-empty">
          <Layers size={28} />
          <p>
            {count > 1 ? (
              <>
                已选 {count} 个片段
                <br />
                可一起拖动、删除、复制
              </>
            ) : (
              <>
                点选时间线上的片段
                <br />
                调整画面、速度、字幕和声音
              </>
            )}
          </p>
          {count > 1 && (
            <button className="text-button danger" onClick={onRemove}>
              <Trash2 size={14} />
              删除所选片段
            </button>
          )}
        </div>
      </aside>
    );
  const isText = clip.text !== undefined;
  const isAudioTrack = track?.kind === 'audio';
  const isImage = asset?.kind === 'image';
  const hasPicture = !isText && !isAudioTrack && asset?.kind !== 'audio';
  const hasSound = !isText && !!asset?.has_audio;
  const tabs: [Tab, string][] = isText
    ? [['clip', '字幕']]
    : [
        ['clip', '片段'],
        ...(hasPicture ? ([['effects', '画面']] as [Tab, string][]) : []),
        ...(hasSound || isAudioTrack ? ([['audio', '声音']] as [Tab, string][]) : []),
      ];
  const current = tabs.some(([t]) => t === tab) ? tab : 'clip';
  const st: SubtitleStyle = clip.style || {};
  const setStyle = (patch: Partial<SubtitleStyle>) => updateClip({ style: { ...st, ...patch } });
  const max = maxDuration(clip, asset);
  const speed = clip.speed ?? 1;
  return (
    <aside className="clip-inspector">
      <div className="panel-heading">
        <h3 title={isText ? clip.text : asset?.name}>{isText ? '字幕' : asset?.name || '素材已删除'}</h3>
      </div>
      {tabs.length > 1 && (
        <div className="inspector-tabs" role="tablist">
          {tabs.map(([t, label]) => (
            <button key={t} role="tab" aria-selected={current === t} className={current === t ? 'on' : ''} onClick={() => setTab(t)}>
              {label}
            </button>
          ))}
        </div>
      )}
      <div className="inspector-content">
        {current === 'clip' && (
          <>
            <div className="form-grid">
              <Slider label="开始时间" value={clip.start} min={0} max={MAX_DURATION - clip.duration} step={0.1} unit="秒" onChange={(v) => updateClip({ start: v })} />
              <Slider label="片段时长" value={clip.duration} min={MIN_CLIP} max={Math.max(MIN_CLIP, max)} step={0.1} unit="秒" onChange={(v) => updateClip({ duration: v })} />
            </div>
            {!isText && !isImage && asset && (
              <Slider
                label="素材入点"
                value={clip.inPoint}
                min={0}
                max={Math.max(0, asset.duration - clip.duration * speed)}
                step={0.1}
                unit="秒"
                onChange={(v) => updateClip({ inPoint: v })}
              />
            )}
            {!isText && !isImage && asset && (
              <p className="field-hint">
                使用素材 {clip.inPoint.toFixed(1)}–{(clip.inPoint + clip.duration * speed).toFixed(1)} 秒，素材共 {asset.duration.toFixed(1)} 秒。拖片段两端也能裁剪。
              </p>
            )}
            {!isText && !isImage && (
              <Chips
                label="速度"
                value={speed}
                options={SPEEDS.map((s) => [s, s + '×'] as [number, string])}
                onChange={(s) => updateClip(setSpeed(clip, s, asset))}
              />
            )}
            {isText && (
              <>
                <label className="field-block">
                  <span className="field-label">字幕内容</span>
                  <textarea aria-label="字幕内容" value={clip.text} maxLength={2000} rows={3} onChange={(e) => updateClip({ text: e.target.value })} />
                </label>
                <Chips
                  label="位置"
                  value={st.position || 'bottom'}
                  options={[
                    ['top', '顶部'],
                    ['middle', '居中'],
                    ['bottom', '底部'],
                  ]}
                  onChange={(v) => setStyle({ position: v })}
                />
                <div className="form-grid">
                  <Slider label="字体大小" value={clip.fontSize} min={12} max={160} step={1} onChange={(v) => updateClip({ fontSize: v })} />
                  <label className="field-block">
                    <span className="field-label">文字颜色</span>
                    <input aria-label="文字颜色" type="color" value={clip.color} onChange={(e) => updateClip({ color: e.target.value })} />
                  </label>
                </div>
                <div className="form-grid">
                  <Slider label="描边粗细" value={st.outline ?? 2} min={0} max={12} step={1} onChange={(v) => setStyle({ outline: v })} />
                  <label className="field-block">
                    <span className="field-label">描边颜色</span>
                    <input aria-label="描边颜色" type="color" value={st.outlineColor || '#000000'} onChange={(e) => setStyle({ outlineColor: e.target.value })} />
                  </label>
                </div>
                <label className="checkbox-label">
                  <input type="checkbox" checked={!!st.bold} onChange={(e) => setStyle({ bold: e.target.checked })} />
                  粗体
                </label>
                <label className="checkbox-label">
                  <input type="checkbox" checked={!!st.box} onChange={(e) => setStyle({ box: e.target.checked })} />
                  文字背景条
                </label>
                {st.box && (
                  <div className="form-grid">
                    <label className="field-block">
                      <span className="field-label">背景颜色</span>
                      <input aria-label="背景颜色" type="color" value={st.boxColor || '#000000'} onChange={(e) => setStyle({ boxColor: e.target.value })} />
                    </label>
                    <Slider label="背景不透明" value={Math.round((st.boxOpacity ?? 0.55) * 100)} min={0} max={100} step={5} unit="%" onChange={(v) => setStyle({ boxOpacity: v / 100 })} />
                  </div>
                )}
                <Slider label="上下微调" value={clip.y} min={-0.5} max={0.5} step={0.01} onChange={(v) => updateClip({ y: v })} />
              </>
            )}
            <div className="form-grid">
              <Slider label="淡入" value={clip.fadeIn} min={0} max={Math.min(10, clip.duration)} step={0.1} unit="秒" onChange={(v) => updateClip({ fadeIn: v })} />
              <Slider label="淡出" value={clip.fadeOut} min={0} max={Math.min(10, clip.duration)} step={0.1} unit="秒" onChange={(v) => updateClip({ fadeOut: v })} />
            </div>
            {!isText && !isAudioTrack && (
              <Chips
                label="进场转场"
                value={clip.transition}
                options={[
                  ['cut', '硬切'],
                  ['dissolve', '叠化'],
                  ['black', '黑场'],
                ]}
                onChange={(v) => {
                  // Dissolve overlaps the previous clip on the same track by 0.4 s.
                  let start = clip.start;
                  if (v === 'dissolve') {
                    const prev = project.clips
                      .filter((c) => c.trackId === clip.trackId && c.id !== clip.id && c.start < clip.start)
                      .sort((a, b) => b.start - a.start)[0];
                    if (prev && Math.abs(prev.start + prev.duration - clip.start) < 0.05) start = Math.max(0, clip.start - 0.4);
                  }
                  updateClip({ transition: v, start });
                }}
              />
            )}
            <button className="text-button danger" onClick={onRemove}>
              <Trash2 size={14} />
              删除片段
            </button>
          </>
        )}
        {current === 'effects' && hasPicture && (
          <>
            <div className="field-block">
              <span className="field-label">画中画位置</span>
              <div className="chip-row">
                {PLACES.map(([name, v]) => (
                  <button
                    key={name}
                    type="button"
                    className={
                      'chip small' +
                      (Math.abs(clip.scale - v.scale!) < 0.01 && Math.abs(clip.x - v.x!) < 0.01 && Math.abs(clip.y - v.y!) < 0.01 ? ' on' : '')
                    }
                    onClick={() => updateClip(v)}
                  >
                    {name}
                  </button>
                ))}
              </div>
              <p className="field-hint">也可以在预览画面里直接拖动选中的片段。上层轨道盖在下层之上。</p>
            </div>
            <Chips
              label="画面填充"
              value={clip.fit}
              options={[
                ['contain', '完整显示'],
                ['cover', '裁切填满'],
              ]}
              onChange={(v) => updateClip({ fit: v })}
            />
            <Slider label="缩放" value={Math.round(clip.scale * 100)} min={10} max={400} step={5} unit="%" onChange={(v) => updateClip({ scale: v / 100 })} />
            <div className="form-grid">
              <Slider label="水平位置" value={clip.x} min={-1} max={1} step={0.01} onChange={(v) => updateClip({ x: v })} />
              <Slider label="垂直位置" value={clip.y} min={-1} max={1} step={0.01} onChange={(v) => updateClip({ y: v })} />
            </div>
            <Slider label="旋转" value={clip.rotation ?? 0} min={-180} max={180} step={1} unit="°" onChange={(v) => updateClip({ rotation: v || undefined })} />
            <Slider
              label="不透明度"
              value={Math.round((clip.opacity ?? 1) * 100)}
              min={0}
              max={100}
              step={5}
              unit="%"
              onChange={(v) => updateClip({ opacity: v >= 100 ? undefined : v / 100 })}
            />
            <Chips label="动态镜头" value={clip.motion || 'none'} options={MOTIONS} onChange={(v) => updateClip({ motion: v === 'none' ? undefined : v })} />
            {clip.motion && clip.motion !== 'none' && (
              <Slider
                label="运动幅度"
                value={Math.round((clip.motionAmount ?? 0.15) * 100)}
                min={5}
                max={50}
                step={5}
                unit="%"
                onChange={(v) => updateClip({ motionAmount: v / 100 })}
              />
            )}
            <button
              className="text-button"
              onClick={() =>
                updateClip({ scale: 1, x: 0, y: 0, rotation: undefined, opacity: undefined, motion: undefined, motionAmount: undefined, fit: 'contain' })
              }
            >
              <RotateCcw size={14} />
              重置画面效果
            </button>
          </>
        )}
        {current === 'audio' && (
          <>
            {hasSound && (
              <>
                <Slider
                  label="片段音量"
                  value={Math.round(clip.volume * 100)}
                  min={0}
                  max={100}
                  step={1}
                  unit="%"
                  onChange={(v) => updateClip({ volume: v / 100 })}
                />
                <label className="checkbox-label">
                  <input type="checkbox" checked={clip.muted} onChange={(e) => updateClip({ muted: e.target.checked })} />
                  静音这个片段
                </label>
              </>
            )}
            {track && track.kind !== 'subtitle' && (
              <div className="track-settings">
                <span className="field-label">整条轨道：{track.name}</span>
                <Slider
                  label="轨道音量"
                  value={Math.round((track.volume ?? 1) * 100)}
                  min={0}
                  max={200}
                  step={5}
                  unit="%"
                  onChange={(v) => updateTrack(track.id, { volume: v === 100 ? undefined : v / 100 })}
                />
                {track.kind === 'audio' && (
                  <label className="checkbox-label">
                    <input type="checkbox" checked={!!track.duck} onChange={(e) => updateTrack(track.id, { duck: e.target.checked || undefined })} />
                    设为背景音乐：有人声或其他声音时自动压低
                  </label>
                )}
                {track.duck && <p className="field-hint">导出时生效。其他轨道一有声音，这条轨道的音量会自动降下来，声音停了再恢复。</p>}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
