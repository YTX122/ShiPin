// Storyboard → editor timeline. Finished shots become video clips in order; every shot with a
// line or caption gets a subtitle clip over the same time span, so the edit lines up even
// before all shots are generated.
import type { Asset, TimelineProject } from './types';
import type { Storyboard } from './director';
import { emptyTimeline, MAX_DURATION } from './timeline';
import { newClip, clipFromAsset } from './edit';

export function storyboardTimeline(
  board: Storyboard,
  results: Record<number, Pick<Asset, 'id' | 'kind' | 'duration'> | undefined>,
): { timeline: TimelineProject; placed: number; missing: number[] } {
  const t = emptyTimeline();
  t.name = (board.title || '编导脚本').slice(0, 100);
  t.aspectRatio =
    board.aspectRatio === '9:16' || board.aspectRatio === '3:4'
      ? '9:16'
      : board.aspectRatio === '1:1'
        ? '1:1'
        : '16:9';
  t.resolution = board.resolution === '1080p' ? '1080p' : '720p';
  const visual = t.tracks.find((x) => x.kind === 'visual')!.id;
  const subtitle = t.tracks.find((x) => x.kind === 'subtitle')!.id;
  let at = 0;
  let placed = 0;
  const missing: number[] = [];
  for (const shot of board.shots) {
    if (at >= MAX_DURATION - 1) break;
    const asset = results[shot.no];
    // keep: only this many seconds of the generated clip go into the cut (fast-cut remakes).
    let len = shot.keep ?? shot.duration;
    if (asset && asset.kind === 'video') {
      const c = clipFromAsset(
        asset,
        visual,
        at,
        shot.keep ? { inPoint: 0, outPoint: Math.min(asset.duration, shot.keep) } : undefined,
      );
      t.clips.push(c);
      len = c.duration;
      placed++;
    } else missing.push(shot.no);
    const text = (shot.line || shot.caption).trim();
    if (text)
      t.clips.push(
        newClip({
          trackId: subtitle,
          start: Math.round(at * 100) / 100,
          duration: Math.round(Math.min(len, MAX_DURATION - at) * 100) / 100,
          text: text.slice(0, 2000),
          style: { outline: 3, position: 'bottom' },
        }),
      );
    at += len;
  }
  return { timeline: t, placed, missing };
}
