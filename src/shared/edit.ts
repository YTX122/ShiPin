// Pure timeline editing operations shared by the editor UI and tests.
import type { Asset, Clip, TimelineProject, Track } from './types';
import { MAX_DURATION, sourceSpan } from './timeline';
export const MIN_CLIP = 0.1;
const r2 = (v: number) => Math.round(v * 1000) / 1000;
export const trackOf = (p: TimelineProject, c: Clip) => p.tracks.find((t) => t.id === c.trackId);
/** Which track kind an asset belongs on. */
export const kindFor = (a: Pick<Asset, 'kind'>): Track['kind'] => (a.kind === 'audio' ? 'audio' : 'visual');
/** Longest a clip may become at its current in-point and speed (source-limited for media). */
export function maxDuration(c: Clip, a?: Pick<Asset, 'kind' | 'duration'>) {
  const room = MAX_DURATION - c.start;
  if (!a || a.kind === 'image' || c.text !== undefined) return room;
  return Math.max(MIN_CLIP, Math.min(room, (a.duration - c.inPoint) / (c.speed ?? 1)));
}
export function newClip(
  base: Partial<Clip> & Pick<Clip, 'trackId' | 'start' | 'duration'>,
): Clip {
  return {
    id: crypto.randomUUID(),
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
    fontSize: 48,
    color: '#ffffff',
    ...base,
  };
}
/** Clip for an asset, using the whole source (or the marked in/out range). */
export function clipFromAsset(
  a: Pick<Asset, 'id' | 'kind' | 'duration'>,
  trackId: string,
  start: number,
  range?: { inPoint: number; outPoint: number },
): Clip {
  const inPoint = a.kind === 'image' ? 0 : Math.max(0, range?.inPoint ?? 0);
  const out = a.kind === 'image' ? 5 : Math.min(a.duration, range?.outPoint ?? a.duration);
  const len = a.kind === 'image' ? 5 : Math.max(MIN_CLIP, out - inPoint);
  return newClip({
    trackId,
    assetId: a.id,
    start: r2(Math.max(0, start)),
    duration: r2(Math.min(len, MAX_DURATION - Math.max(0, start))),
    inPoint: r2(inPoint),
  });
}
/** End of the last clip on a track (where a new clip is appended). */
export const trackEnd = (p: TimelineProject, trackId: string) =>
  Math.max(0, ...p.clips.filter((c) => c.trackId === trackId).map((c) => c.start + c.duration));
/** Snap targets: 0, playhead, and every clip edge except the ones being moved. */
export function snapPoints(p: TimelineProject, exclude: Set<string>, playhead?: number) {
  const pts = [0];
  if (playhead !== undefined) pts.push(playhead);
  for (const c of p.clips) if (!exclude.has(c.id)) pts.push(c.start, c.start + c.duration);
  return pts;
}
/** Nudge t onto the nearest snap point within `px` pixels at the given zoom. */
export function snapTo(t: number, points: number[], zoom: number, px = 8) {
  let best = t;
  let dist = px / zoom;
  for (const q of points) {
    const d = Math.abs(q - t);
    if (d < dist) {
      dist = d;
      best = q;
    }
  }
  return best;
}
/** Trim the left edge to a new start; moves the in-point with it. */
export function trimStart(c: Clip, newStart: number, a?: Pick<Asset, 'kind' | 'duration'>): Clip {
  const speed = c.speed ?? 1;
  const end = c.start + c.duration;
  const isMedia = a && a.kind !== 'image' && c.text === undefined;
  // Cannot pull the start before the source's first frame.
  const earliest = isMedia ? c.start - c.inPoint / speed : 0;
  const s = Math.min(end - MIN_CLIP, Math.max(0, earliest, newStart));
  const delta = s - c.start;
  return {
    ...c,
    start: r2(s),
    duration: r2(end - s),
    inPoint: isMedia ? r2(Math.max(0, c.inPoint + delta * speed)) : c.inPoint,
    fadeIn: Math.min(c.fadeIn, end - s),
    fadeOut: Math.min(c.fadeOut, end - s),
  };
}
/** Trim the right edge to a new end. */
export function trimEnd(c: Clip, newEnd: number, a?: Pick<Asset, 'kind' | 'duration'>): Clip {
  const max = maxDuration(c, a);
  const d = Math.min(max, Math.max(MIN_CLIP, newEnd - c.start));
  return { ...c, duration: r2(d), fadeIn: Math.min(c.fadeIn, d), fadeOut: Math.min(c.fadeOut, d) };
}
/** Delete clips; with ripple, later clips on the same tracks slide left to close the gap. */
export function removeClips(p: TimelineProject, ids: Set<string>, ripple: boolean): TimelineProject {
  const removed = p.clips.filter((c) => ids.has(c.id));
  let clips = p.clips.filter((c) => !ids.has(c.id));
  if (ripple)
    for (const gone of [...removed].sort((a, b) => b.start - a.start)) {
      clips = clips.map((c) =>
        c.trackId === gone.trackId && c.start >= gone.start + gone.duration - 1e-3
          ? { ...c, start: r2(Math.max(0, c.start - gone.duration)) }
          : c,
      );
    }
  return { ...p, clips };
}
/** Paste copied clips at `at`, keeping their relative offsets and tracks. */
export function pasteClips(p: TimelineProject, copied: Clip[], at: number): { project: TimelineProject; ids: string[] } {
  if (!copied.length) return { project: p, ids: [] };
  const first = Math.min(...copied.map((c) => c.start));
  const fresh = copied
    .filter((c) => p.tracks.some((t) => t.id === c.trackId))
    .map((c) => ({ ...c, id: crypto.randomUUID(), start: r2(Math.max(0, at + c.start - first)) }));
  return { project: { ...p, clips: [...p.clips, ...fresh] }, ids: fresh.map((c) => c.id) };
}
/** Speed change keeps the same source range: duration shrinks/grows accordingly. */
export function setSpeed(c: Clip, speed: number, a?: Pick<Asset, 'kind' | 'duration'>): Clip {
  const s = Math.min(4, Math.max(0.25, speed));
  const span = sourceSpan(c);
  const next = { ...c, speed: s === 1 ? undefined : s, duration: r2(Math.max(MIN_CLIP, span / s)) };
  return { ...next, duration: Math.min(next.duration, maxDuration(next, a)) };
}
/** Tick spacing (seconds) that keeps ruler labels ~80px+ apart. */
export function rulerStep(zoom: number) {
  for (const s of [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]) if (s * zoom >= 80) return s;
  return 600;
}
export function rulerLabel(t: number) {
  const m = Math.floor(t / 60);
  const s = t % 60;
  return `${m}:${(s < 10 ? '0' : '') + (Number.isInteger(s) ? s : s.toFixed(1))}`;
}
