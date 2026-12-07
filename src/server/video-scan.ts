// Pure part of the reference-video analysis (unit-tested). One ffmpeg pass gives every frame's
// scene-change score, mean luma and saturation; from that we find cuts, single-frame flashes
// (白闪 / 黑闪 / 反相), shots, and which frames go on the contact sheets the model looks at.
// Same idea as the user's video-style-recreation skill: every shot gets seen, with frame numbers
// and timestamps printed on the image, instead of a handful of anonymous keyframes.

export interface FrameStat {
  n: number; // 0-based, display order
  t: number; // seconds from the first frame
  scene: number; // 0..1
  y: number; // mean luma 0..255 on a small proxy
  sat: number; // mean saturation
}
export interface Flash {
  start: number; // first frame number of the flash
  end: number; // last frame number (inclusive)
  t: number;
  frames: number;
  kind: 'bright' | 'dark';
  y: [number, number, number]; // before / during / after
}
export interface Shot {
  no: number;
  start: number; // seconds
  end: number;
  first: number; // frame numbers, inclusive
  last: number;
  y: number;
  sat: number;
}
export interface Tile {
  n: number;
  t: number;
  shot: number;
  role: 'start' | 'mid' | 'end' | 'flash' | 'only';
}

/**
 * `metadata=print` output → per-frame stats. Each print filter writes its own
 * "frame:N pts:… pts_time:T" header followed by its key, so the same frame shows up once per
 * filter, in any interleaving: merge by frame number.
 */
export function parseFrameStats(log: string): FrameStat[] {
  const byN = new Map<number, FrameStat>();
  let cur: FrameStat | null = null;
  for (const line of log.split('\n')) {
    const f = line.match(/^frame:(\d+)\s+pts:\S+\s+pts_time:(-?[\d.]+)/);
    if (f) {
      const n = Number(f[1]);
      cur = byN.get(n) ?? { n, t: Number(f[2]), scene: 0, y: 0, sat: 0 };
      byN.set(n, cur);
      continue;
    }
    if (!cur) continue;
    const m = line.match(/^lavfi\.(scene_score|signalstats\.YAVG|signalstats\.SATAVG)=([\d.]+)/);
    if (!m) continue;
    const v = Number(m[2]);
    if (m[1] === 'scene_score') cur.scene = v;
    else if (m[1].endsWith('YAVG')) cur.y = v;
    else cur.sat = v;
  }
  const out = [...byN.values()].sort((a, b) => a.n - b.n);
  const t0 = out[0]?.t ?? 0;
  for (const x of out) x.t = Math.round((x.t - t0) * 10000) / 10000;
  return out;
}

const CUT = 0.32;

/**
 * Cuts and flashes. A flash is a run of ≤ ~0.15 s that jumps far from the frames before it and
 * then comes back to them: an edit effect (white/black flash, negative frame), not a new shot.
 * A short insert that does not come back (e.g. 3 frames of clouds) stays as two cuts.
 */
export function detectEvents(frames: FrameStat[], fps: number) {
  const maxRun = Math.max(1, Math.round((fps || 30) * 0.15));
  const flashes: Flash[] = [];
  const inFlash = new Set<number>();
  for (let i = 1; i < frames.length - 1; i++) {
    const before = frames[i - 1];
    if (Math.abs(frames[i].y - before.y) < 50) continue;
    for (let len = 1; len <= maxRun && i + len < frames.length; len++) {
      const run = frames.slice(i, i + len);
      const after = frames[i + len];
      const level = run.reduce((s, f) => s + f.y, 0) / len;
      const steady = run.every((f) => Math.abs(f.y - level) < 30);
      if (!steady) break;
      if (Math.abs(level - before.y) >= 50 && Math.abs(after.y - before.y) < 25 && Math.abs(after.y - level) >= 40) {
        flashes.push({
          start: run[0].n,
          end: run[len - 1].n,
          t: run[0].t,
          frames: len,
          kind: level > before.y ? 'bright' : 'dark',
          y: [Math.round(before.y), Math.round(level), Math.round(after.y)],
        });
        for (let k = i; k <= i + len; k++) inFlash.add(k);
        i += len;
        break;
      }
    }
  }
  const cuts = frames.filter((f, i) => i > 0 && f.scene > CUT && !inFlash.has(i)).map((f) => f.n);
  return { cuts, flashes };
}

export function shotsFrom(frames: FrameStat[], cuts: number[], end: number): Shot[] {
  if (!frames.length) return [];
  const idx = new Map(frames.map((f, i) => [f.n, i]));
  const starts = [0, ...cuts.map((n) => idx.get(n)!).filter((i) => i > 0)].sort((a, b) => a - b);
  return starts.map((s, k) => {
    const e = (starts[k + 1] ?? frames.length) - 1;
    const part = frames.slice(s, e + 1);
    return {
      no: k + 1,
      start: frames[s].t,
      end: k + 1 < starts.length ? frames[starts[k + 1]].t : end,
      first: frames[s].n,
      last: frames[e].n,
      y: Math.round(part.reduce((a, f) => a + f.y, 0) / part.length),
      sat: Math.round(part.reduce((a, f) => a + f.sat, 0) / part.length),
    };
  });
}

/**
 * Which frames go on the contact sheets. Every shot gets at least one frame while the budget
 * allows; longer shots get start / middle / end so camera moves are visible; every flash gets its
 * own frame. Over budget: drop middles, then ends, then spread evenly keeping the first two and
 * the last shot.
 */
export function planTiles(shots: Shot[], flashes: Flash[], budget: number): { tiles: Tile[]; unseen: number[] } {
  const flashTiles: Tile[] = flashes.slice(0, Math.floor(budget / 4)).map((f) => ({
    n: f.start,
    t: f.t,
    shot: shots.find((s) => f.start >= s.first && f.start <= s.last)?.no ?? 0,
    role: 'flash',
  }));
  const room = Math.max(1, budget - flashTiles.length);
  const pick = (s: Shot, at: number) => Math.min(s.last, Math.max(s.first, Math.round(s.first + (s.last - s.first) * at)));
  const per = (s: Shot, level: number): Tile[] => {
    const len = s.end - s.start;
    const want = level >= 2 && len >= 2.5 ? 3 : level >= 1 && len >= 1.2 ? 2 : 1;
    const ats = want === 3 ? [0.12, 0.5, 0.88] : want === 2 ? [0.15, 0.85] : [0.5];
    const roles: Tile['role'][] = want === 3 ? ['start', 'mid', 'end'] : want === 2 ? ['start', 'end'] : ['only'];
    const seen = new Set<number>();
    return ats
      .map((a, i) => ({ n: pick(s, a), t: 0, shot: s.no, role: roles[i] }))
      .filter((x) => (seen.has(x.n) ? false : (seen.add(x.n), true)));
  };
  let chosen = shots;
  let tiles: Tile[] = [];
  for (const level of [2, 1, 0]) {
    tiles = shots.flatMap((s) => per(s, level));
    if (tiles.length <= room) break;
  }
  if (tiles.length > room) {
    const keep = new Set([0, 1, shots.length - 1].filter((i) => i >= 0 && i < shots.length));
    for (let k = 0; keep.size < room && k < room * 3; k++)
      keep.add(Math.round(((shots.length - 1) * k) / Math.max(1, room - 1)));
    chosen = [...keep].sort((a, b) => a - b).slice(0, room).map((i) => shots[i]);
    tiles = chosen.flatMap((s) => per(s, 0));
  }
  const all = [...tiles, ...flashTiles.filter((f) => !tiles.some((t) => t.n === f.n))].sort((a, b) => a.n - b.n);
  const covered = new Set(all.map((t) => t.shot));
  return { tiles: all, unseen: shots.filter((s) => !covered.has(s.no)).map((s) => s.no) };
}

/** Sheet layout: portrait sources get tall tiles in wide rows, landscape gets a 5×4 grid. */
export function sheetLayout(width: number, height: number) {
  const portrait = height > width * 1.05;
  return portrait
    ? { tileW: 162, tileH: 288, cols: 7, rows: 2 }
    : { tileW: 256, tileH: Math.round((256 * (height || 9)) / (width || 16) / 2) * 2 || 144, cols: 5, rows: 4 };
}

const f2 = (v: number) => v.toFixed(2);
/** The text the model reads next to the sheets. */
export function scanSummary(o: {
  shots: Shot[];
  flashes: Flash[];
  tiles: Tile[];
  unseen: number[];
  perSheet: number;
  fps: number;
}) {
  const where = new Map<number, string[]>();
  o.tiles.forEach((t, i) => {
    const label = `表${Math.floor(i / o.perSheet) + 1}-${(i % o.perSheet) + 1}`;
    where.set(t.shot, [...(where.get(t.shot) || []), label]);
  });
  const rows = o.shots.map(
    (s) =>
      `| ${s.no} | ${f2(s.start)}–${f2(s.end)} | ${f2(s.end - s.start)} | F${s.first}–F${s.last} | ${s.y} | ${s.sat} | ${where.get(s.no)?.join(' ') || '未上表'} |`,
  );
  const lines = [
    '镜头表（按剪辑点自动切分；时间单位秒，左闭右开；帧号从 0 起、含首尾；亮度 0–255、饱和度为缩略图均值，只作相对比较）：',
    '| 镜 | 时间 | 时长 | 帧号 | 亮度 | 饱和度 | 联系表位置 |',
    '|---|---|---|---|---|---|---|',
    ...rows,
  ];
  if (o.flashes.length)
    lines.push(
      '',
      `闪帧（亮度突变后回到原画面，${o.fps ? Math.round(o.fps) + ' fps' : ''}；是白闪、负片反相还是黑闪，以联系表画面为准）：`,
      ...o.flashes.map(
        (f) =>
          `- F${f.start}${f.frames > 1 ? '–F' + f.end : ''}，${f2(f.t)} 秒，${f.frames} 帧，${f.kind === 'bright' ? '变亮' : '变暗'}（亮度 ${f.y[0]} → ${f.y[1]} → ${f.y[2]}）`,
      ),
    );
  if (o.unseen.length)
    lines.push('', `镜头太多，联系表没放下这些镜：${o.unseen.join('、')}。它们只有时间和亮度数据，拆解时标「未上表」，不要编画面。`);
  return lines.join('\n');
}
