import type { Clip, TimelineProject } from './types';
export const MAX_DURATION = 1800;
export const MAX_DURATION_LABEL = '30 分钟';
/** Seconds of source media a clip consumes (speed-adjusted). */
export const sourceSpan = (c: Clip) => c.duration * (c.speed ?? 1);
export function emptyTimeline(): TimelineProject {
  return {
    version: 1,
    name: '未命名作品',
    aspectRatio: '16:9',
    resolution: '1080p',
    fps: 25,
    tracks: [
      { id: 'visual-1', name: '画面 1', kind: 'visual', muted: false },
      { id: 'audio-1', name: '声音 1', kind: 'audio', muted: false },
      { id: 'subtitle-1', name: '字幕 1', kind: 'subtitle', muted: false },
    ],
    clips: [],
  };
}
export function duration(p: TimelineProject) {
  return Math.max(0, ...p.clips.map((c) => c.start + c.duration));
}
export function dimensions(p: Pick<TimelineProject, 'resolution' | 'aspectRatio'>) {
  const n = p.resolution === '1080p' ? 1080 : 720;
  return p.aspectRatio === '16:9'
    ? { width: Math.round((n * 16) / 9), height: n }
    : p.aspectRatio === '9:16'
      ? { width: n, height: Math.round((n * 16) / 9) }
      : { width: n, height: n };
}
export function clipOpacity(c: Clip, t: number) {
  if (t < c.start || t >= c.start + c.duration) return 0;
  const local = t - c.start;
  const fi = Math.min(c.duration, Math.max(c.fadeIn, c.transition !== 'cut' ? 0.4 : 0));
  const fo = Math.min(c.duration, Math.max(c.fadeOut, c.transition === 'black' ? 0.4 : 0));
  return Math.max(0, Math.min(1, fi ? local / fi : 1, fo ? (c.duration - local) / fo : 1));
}
export function snap(t: number, p: TimelineProject, exclude?: string, threshold = 0.15) {
  const points = [
    0,
    ...p.clips.filter((c) => c.id !== exclude).flatMap((c) => [c.start, c.start + c.duration]),
  ];
  const nearest = points.reduce(
    (best, n) => (Math.abs(n - t) < Math.abs(best - t) ? n : best),
    points[0],
  );
  return Math.max(0, Math.abs(nearest - t) < threshold ? nearest : t);
}
export function splitClip(c: Clip, time: number): [Clip, Clip] | null {
  const at = time - c.start;
  if (at <= 0.05 || at >= c.duration - 0.05) return null;
  return [
    { ...c, duration: at, fadeIn: Math.min(c.fadeIn, at), fadeOut: 0 },
    {
      ...c,
      id: crypto.randomUUID(),
      start: time,
      inPoint: c.inPoint + at * (c.speed ?? 1),
      duration: c.duration - at,
      fadeOut: Math.min(c.fadeOut, c.duration - at),
      fadeIn: 0,
      transition: 'cut',
    },
  ];
}
export function timecode(seconds: number) {
  const n = Math.max(0, seconds);
  return `${Math.floor(n / 60)
    .toString()
    .padStart(2, '0')}:${Math.floor(n % 60)
    .toString()
    .padStart(2, '0')}.${Math.floor((n % 1) * 100)
    .toString()
    .padStart(2, '0')}`;
}
export function toSrt(clips: Clip[]) {
  const stamp = (n: number) => new Date(n * 1000).toISOString().slice(11, 23).replace('.', ',');
  return clips
    .filter((c) => c.text)
    .sort((a, b) => a.start - b.start)
    .map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.start + c.duration)}\n${c.text}\n`)
    .join('\n');
}
export function parseSrt(text: string, trackId: string): Clip[] {
  return text
    .replace(/\r/g, '')
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean)
    .map((block) => {
      const lines = block.split('\n');
      const i = lines.findIndex((l) => l.includes('-->'));
      const match = lines[i]?.match(
        /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/,
      );
      if (!match) throw new Error('SRT 时间格式不正确');
      const v = match.slice(1).map(Number);
      const start = v[0] * 3600 + v[1] * 60 + v[2] + v[3] / 1000;
      const end = v[4] * 3600 + v[5] * 60 + v[6] + v[7] / 1000;
      if (end <= start || end > MAX_DURATION) throw new Error('字幕时间超出 30 分钟范围');
      return {
        id: crypto.randomUUID(),
        trackId,
        start,
        duration: end - start,
        inPoint: 0,
        volume: 1,
        muted: false,
        fit: 'contain',
        scale: 1,
        x: 0,
        y: 0,
        fadeIn: 0,
        fadeOut: 0,
        transition: 'cut',
        text: lines.slice(i + 1).join('\n'),
        fontSize: 48,
        color: '#ffffff',
      };
    });
}
