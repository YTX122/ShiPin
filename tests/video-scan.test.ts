import { it, expect, describe } from 'vitest';
import { parseFrameStats, detectEvents, shotsFrom, planTiles, sheetLayout, scanSummary, type FrameStat } from '../src/server/video-scan';

/** Frames at 30 fps from [luma, scene] pairs. */
const clip = (spec: [number, number][]): FrameStat[] =>
  spec.map(([y, scene], n) => ({ n, t: Math.round((n / 30) * 10000) / 10000, y, sat: 10, scene }));
const flat = (n: number, y: number): [number, number][] => Array.from({ length: n }, () => [y, 0.01]);

describe('reading ffmpeg per-frame stats', () => {
  it('merges the three metadata=print streams by frame number and zeroes time', () => {
    const log = [
      'frame:0    pts:1000  pts_time:1.5',
      'lavfi.scene_score=0.000000',
      'frame:0    pts:1000  pts_time:1.5',
      'lavfi.signalstats.YAVG=80.5',
      'frame:1    pts:1001  pts_time:1.5333',
      'lavfi.scene_score=0.9',
      'frame:0    pts:1000  pts_time:1.5',
      'lavfi.signalstats.SATAVG=27.5',
      'frame:1    pts:1001  pts_time:1.5333',
      'lavfi.signalstats.YAVG=200',
    ].join('\n');
    expect(parseFrameStats(log)).toEqual([
      { n: 0, t: 0, scene: 0, y: 80.5, sat: 27.5 },
      { n: 1, t: 0.0333, scene: 0.9, y: 200, sat: 0 },
    ]);
  });
});

describe('cuts and flashes', () => {
  it('treats a 1-frame white flash and a 4-frame negative as flashes, not shots', () => {
    // Like the reference ad: F046 one bright frame; F156–159 four bright frames, then back.
    const f = clip([...flat(46, 30), [200, 1], ...flat(20, 35), [70, 0.4], ...flat(20, 72), [175, 1], [175, 0], [176, 0], [176, 0], [71, 1], ...flat(10, 70)]);
    const { cuts, flashes } = detectEvents(f, 30);
    expect(flashes.map((x) => [x.start, x.end, x.kind])).toEqual([
      [46, 46, 'bright'],
      [88, 91, 'bright'],
    ]);
    expect(cuts).toEqual([67]);
  });
  it('keeps a short insert that does not return as two cuts', () => {
    const f = clip([...flat(30, 40), [180, 0.9], [182, 0], [181, 0], [90, 0.8], ...flat(20, 90)]);
    const { cuts, flashes } = detectEvents(f, 30);
    expect(flashes).toEqual([]);
    expect(cuts).toEqual([30, 33]);
  });
  it('finds dark flashes too', () => {
    const f = clip([...flat(10, 100), [16, 0.9], [101, 0.9], ...flat(10, 100)]);
    expect(detectEvents(f, 30).flashes[0]).toMatchObject({ start: 10, kind: 'dark', frames: 1 });
  });
  it('splits shots at cuts with frame ranges and end times', () => {
    const f = clip([...flat(30, 40), [90, 0.8], ...flat(29, 90)]);
    expect(shotsFrom(f, [30], 2)).toMatchObject([
      { no: 1, start: 0, end: 1, first: 0, last: 29 },
      { no: 2, start: 1, end: 2, first: 30, last: 59 },
    ]);
  });
});

describe('contact sheet plan', () => {
  const shot = (no: number, start: number, end: number) => ({ no, start, end, first: Math.round(start * 30), last: Math.round(end * 30) - 1, y: 50, sat: 10 });
  it('gives long shots start/mid/end and short ones a single frame, plus every flash', () => {
    const shots = [shot(1, 0, 0.5), shot(2, 0.5, 4), shot(3, 4, 5.5)];
    const flash = { start: 20, end: 20, t: 0.67, frames: 1, kind: 'bright' as const, y: [1, 2, 3] as [number, number, number] };
    const { tiles, unseen } = planTiles(shots, [flash], 40);
    expect(tiles.filter((t) => t.shot === 2)).toHaveLength(4); // start / flash / mid / end
    expect(tiles.filter((t) => t.shot === 1).map((t) => t.role)).toEqual(['only']);
    expect(tiles.filter((t) => t.shot === 3).map((t) => t.role)).toEqual(['start', 'end']);
    expect(tiles.some((t) => t.role === 'flash' && t.n === 20)).toBe(true);
    expect(unseen).toEqual([]);
    expect([...tiles].sort((a, b) => a.n - b.n)).toEqual(tiles);
  });
  it('drops detail before dropping shots, and keeps the hook and the ending when it must', () => {
    const many = Array.from({ length: 60 }, (_, i) => shot(i + 1, i, i + 1));
    const a = planTiles(many, [], 120);
    expect(new Set(a.tiles.map((t) => t.shot)).size).toBe(60);
    const b = planTiles(many, [], 20);
    expect(b.tiles).toHaveLength(20);
    expect(b.tiles[0].shot).toBe(1);
    expect(b.tiles[1].shot).toBe(2);
    expect(b.tiles[b.tiles.length - 1].shot).toBe(60);
    expect(b.unseen).toHaveLength(40);
  });
  it('uses tall tiles for vertical video', () => {
    expect(sheetLayout(720, 1280)).toMatchObject({ cols: 7, rows: 2 });
    expect(sheetLayout(1920, 1080)).toEqual({ tileW: 256, tileH: 144, cols: 5, rows: 4 });
  });
  it('writes a shot table that points at sheet positions and lists flashes', () => {
    const shots = [shot(1, 0, 0.5), shot(2, 0.5, 4)];
    const flash = { start: 20, end: 23, t: 0.67, frames: 4, kind: 'bright' as const, y: [73, 176, 71] as [number, number, number] };
    const { tiles, unseen } = planTiles(shots, [flash], 20);
    const s = scanSummary({ shots, flashes: [flash], tiles, unseen, perSheet: 20, fps: 30 });
    expect(s).toContain('| 1 | 0.00–0.50 | 0.50 | F0–F14 |');
    expect(s).toContain('表1-1');
    expect(s).toContain('F20–F23，0.67 秒，4 帧，变亮（亮度 73 → 176 → 71）');
  });
});
