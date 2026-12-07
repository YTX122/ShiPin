import { describe, it, expect } from 'vitest';
import {
  emptyTimeline,
  duration,
  dimensions,
  splitClip,
  snap,
  clipOpacity,
  parseSrt,
  toSrt,
} from '../src/shared/timeline';
import { generationSchema, timelineSchema } from '../src/shared/validation';
import {
  clipFromAsset,
  trimStart,
  trimEnd,
  removeClips,
  pasteClips,
  setSpeed,
  snapTo,
  snapPoints,
  rulerStep,
} from '../src/shared/edit';
import { providerPayload, safeResultUrl, capabilities } from '../src/server/provider';
import type { Clip, GenerationInput } from '../src/shared/types';
const clip: Clip = {
  id: 'c1',
  trackId: 'v1',
  start: 1,
  duration: 4,
  inPoint: 2,
  volume: 1,
  muted: false,
  fit: 'contain',
  scale: 1,
  x: 0,
  y: 0,
  fadeIn: 1,
  fadeOut: 1,
  transition: 'cut',
  fontSize: 48,
  color: '#ffffff',
};
describe('shared timeline rules', () => {
  it('uses version 1, empty duration and validated 1080 output dimensions', () => {
    const p = emptyTimeline();
    expect(p.version).toBe(1);
    expect(duration(p)).toBe(0);
    p.resolution = '1080p';
    expect(dimensions(p)).toEqual({ width: 1920, height: 1080 });
    p.aspectRatio = '9:16';
    expect(dimensions(p)).toEqual({ width: 1080, height: 1920 });
    p.aspectRatio = '1:1';
    expect(dimensions(p)).toEqual({ width: 1080, height: 1080 });
  });
  it('splits source in-point and clears internal fades', () => {
    const [a, b] = splitClip(clip, 3)!;
    expect(a.duration).toBe(2);
    expect(b.inPoint).toBe(4);
    expect(b.duration).toBe(2);
    expect(a.fadeOut).toBe(0);
    expect(b.fadeIn).toBe(0);
    expect(splitClip(clip, 1)).toBeNull();
  });
  it('uses identical visible time and fades', () => {
    expect(clipOpacity(clip, 0)).toBe(0);
    expect(clipOpacity(clip, 1.5)).toBeCloseTo(0.5);
    expect(clipOpacity(clip, 4.5)).toBeCloseTo(0.5);
    expect(clipOpacity(clip, 5)).toBe(0);
  });
  it('snaps to nearest boundary within threshold', () => {
    expect(snap(2.09, { ...emptyTimeline(), clips: [{ ...clip, start: 2, duration: 2 }] })).toBe(2);
    expect(snap(2.3, { ...emptyTimeline(), clips: [{ ...clip, start: 2, duration: 2 }] })).toBe(
      2.3,
    );
  });
  it('round trips Chinese SRT and rejects negative ranges', () => {
    const c = parseSrt('1\n00:00:01,200 --> 00:00:02,800\n你好，世界\n', 'sub');
    expect(c[0].start).toBe(1.2);
    expect(c[0].text).toBe('你好，世界');
    expect(parseSrt(toSrt(c), 'sub')[0].duration).toBeCloseTo(1.6);
    expect(() => parseSrt('1\n00:00:03,000 --> 00:00:02,000\nx', 's')).toThrow();
  });
  it('accepts long clips up to 30 minutes and rejects anything past it', () => {
    const p = emptyTimeline();
    p.clips = [
      { ...clip, trackId: p.tracks[0].id, start: 0, duration: 1500, inPoint: 0, assetId: crypto.randomUUID() },
    ];
    expect(timelineSchema.safeParse(p).success).toBe(true);
    p.clips = [
      { ...clip, trackId: p.tracks[0].id, start: 1799, duration: 2, assetId: crypto.randomUUID() },
    ];
    expect(timelineSchema.safeParse(p).success).toBe(false);
    p.clips = [];
    p.tracks.push(p.tracks[0]);
    expect(timelineSchema.safeParse(p).success).toBe(false);
  });
});
describe('provider boundary (no network)', () => {
  const i: GenerationInput = {
    mode: 'text',
    prompt: '晨光中的森林缓慢推进',
    duration: 6,
    aspectRatio: '16:9',
    clipStart: 0,
    preprocessor: 'depth',
    strength: 0.8,
    consent: true,
  };
  it('rejects unsupported generation duration and missing consent/reference', () => {
    expect(generationSchema.safeParse({ ...i, duration: 12 }).success).toBe(false);
    expect(generationSchema.safeParse({ ...i, consent: false }).success).toBe(false);
    expect(generationSchema.safeParse({ ...i, mode: 'image' }).success).toBe(false);
  });
  it('maps real model paths and never disables safety', () => {
    expect(capabilities.map((x) => x.modelId)).toEqual([
      'fal-ai/ltx-2.3/text-to-video',
      'fal-ai/ltx-2.3/image-to-video',
      'fal-ai/ltx-2-19b/video-to-video',
    ]);
    expect(providerPayload(i).enable_safety_checker).toBe(true);
    expect(providerPayload({ ...i, mode: 'image' }, 'ref')).toMatchObject({ image_url: 'ref' });
    expect(providerPayload({ ...i, mode: 'video' }, 'ref')).toMatchObject({
      video_url: 'ref',
      preprocessor: 'depth',
      ic_lora: 'match_preprocessor',
      match_video_length: true,
    });
  });
  it.each([
    'http://fal.media/a',
    'https://fal.media.attacker.test/a',
    'http://127.0.0.1/a',
    'https://user:password@fal.media/a',
    'https://fal.media:8443/a',
    'file:///etc/passwd',
  ])('rejects untrusted result URL %s', (url) => {
    expect(() => safeResultUrl(url)).toThrow();
  });
  it('allows only provider HTTPS CDN hosts', () => {
    expect(safeResultUrl('https://v3.fal.media/files/a.mp4').hostname).toBe('v3.fal.media');
  });
});

describe('editor operations', () => {
  const video = { id: crypto.randomUUID(), kind: 'video' as const, duration: 95 };
  it('adds the whole source, not a 10 s cut, and honours a marked range', () => {
    expect(clipFromAsset(video, 't', 0).duration).toBe(95);
    const part = clipFromAsset(video, 't', 3, { inPoint: 20, outPoint: 32.5 });
    expect(part).toMatchObject({ start: 3, inPoint: 20, duration: 12.5 });
    expect(clipFromAsset({ ...video, kind: 'image' }, 't', 0).duration).toBe(5);
  });
  it('trims edges without running past the source', () => {
    const c = { ...clip, start: 10, duration: 20, inPoint: 5 };
    const a = { kind: 'video' as const, duration: 40 };
    expect(trimStart(c, 12, a)).toMatchObject({ start: 12, duration: 18, inPoint: 7 });
    // can only pull 5 s earlier: the in-point reaches the first frame
    expect(trimStart(c, 0, a)).toMatchObject({ start: 5, inPoint: 0, duration: 25 });
    expect(trimEnd(c, 100, a).duration).toBe(35);
    expect(trimEnd(c, 10.01, a).duration).toBeCloseTo(0.1);
  });
  it('ripple delete closes the gap on the same track only', () => {
    const p = emptyTimeline();
    const v = p.tracks[0].id;
    const s = p.tracks[2].id;
    p.clips = [
      { ...clip, id: 'a', trackId: v, start: 0, duration: 4 },
      { ...clip, id: 'b', trackId: v, start: 4, duration: 3 },
      { ...clip, id: 'c', trackId: v, start: 7, duration: 2 },
      { ...clip, id: 'd', trackId: s, start: 8, duration: 1, text: 'x' },
    ];
    const r = removeClips(p, new Set(['b']), true);
    expect(r.clips.find((c) => c.id === 'c')!.start).toBe(4);
    expect(r.clips.find((c) => c.id === 'd')!.start).toBe(8);
    expect(removeClips(p, new Set(['b']), false).clips.find((c) => c.id === 'c')!.start).toBe(7);
  });
  it('pastes at the playhead keeping relative offsets', () => {
    const p = emptyTimeline();
    const v = p.tracks[0].id;
    const copied = [
      { ...clip, id: 'a', trackId: v, start: 2, duration: 1 },
      { ...clip, id: 'b', trackId: v, start: 5, duration: 1 },
    ];
    const { project, ids } = pasteClips(p, copied, 20);
    expect(ids).toHaveLength(2);
    expect(project.clips.map((c) => c.start).sort((a, b) => a - b)).toEqual([20, 23]);
  });
  it('speed keeps the source range and splitting respects speed', () => {
    const c = { ...clip, start: 0, duration: 10, inPoint: 0 };
    const fast = setSpeed(c, 2, { kind: 'video', duration: 60 });
    expect(fast).toMatchObject({ speed: 2, duration: 5 });
    const [, right] = splitClip(fast, 2)!;
    expect(right.inPoint).toBe(4);
    expect(setSpeed(fast, 1, { kind: 'video', duration: 60 }).speed).toBeUndefined();
  });
  it('snaps within 8 px and picks readable ruler steps', () => {
    const p = emptyTimeline();
    p.clips = [{ ...clip, trackId: p.tracks[0].id, start: 10, duration: 5 }];
    const pts = snapPoints(p, new Set(), 30);
    expect(snapTo(14.9, pts, 40)).toBe(15);
    expect(snapTo(14, pts, 40)).toBe(14);
    expect(snapTo(29.9, pts, 40)).toBe(30);
    expect(rulerStep(40)).toBe(2);
    expect(rulerStep(1)).toBe(120);
  });
});
