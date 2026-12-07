// Turns user media into something a chat model can look at. Chat models take images only, so a
// video becomes a frame-by-frame scan (cuts, flashes, shot table) plus labelled contact sheets.
import path from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { config } from './config';
import { materialize } from './storage';
import { run, type AssetRow } from './media';
import { tempDir, removeTemp } from './temp';
import type { VideoMetrics } from '../shared/director';
import { parseFrameStats, detectEvents, shotsFrom, planTiles, sheetLayout, scanSummary } from './video-scan';

const LONG_EDGE = 1024;
export const VIDEO_WINDOW = 120; // seconds analysed from the start of a reference video
// Contact sheets per reference video: 6 × 20 tiles = up to 120 frames in 6 images. The gateway
// drops requests with ~12 separate images (HTTP 502, 2026-11-11); 6 sheets stay well under that.
export const MAX_SHEETS = 6;

const ext = (a: AssetRow) => a.object_key.split('.').pop() || 'bin';
function fitted(w: number, h: number, edge: number) {
  const s = Math.min(1, edge / Math.max(w || edge, h || edge));
  return {
    w: Math.max(2, Math.round(((w || edge) * s) / 2) * 2),
    h: Math.max(2, Math.round(((h || edge) * s) / 2) * 2),
  };
}

/** JPEG data URL, long edge ≤ 1024, transparency flattened onto white. */
export async function imageDataUrl(a: AssetRow): Promise<string> {
  const dir = await tempDir('vision-');
  try {
    const src = path.join(dir, 'in.' + ext(a));
    const out = path.join(dir, 'out.jpg');
    await materialize(a.object_key, src);
    const { w, h } = fitted(a.width, a.height, LONG_EDGE);
    await run(config.ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-protocol_whitelist',
      'file,pipe',
      '-i',
      src,
      '-f',
      'lavfi',
      '-i',
      `color=c=white:s=${w}x${h}`,
      '-filter_complex',
      `[0:v]scale=${w}:${h}:flags=lanczos,format=rgba[fg];[1:v][fg]overlay=shortest=1,format=yuvj420p`,
      '-frames:v',
      '1',
      '-q:v',
      '4',
      out,
    ]);
    return 'data:image/jpeg;base64,' + (await readFile(out)).toString('base64');
  } finally {
    await removeTemp(dir);
  }
}

/** "前 30 秒" / "开头20s" / "first 15 seconds" in the user's message → seconds to analyse. */
export function requestedWindow(text: string): number | null {
  const m =
    text.match(/(?:前|开头|头)\s*(\d{1,3})\s*(?:秒|s\b|sec)/i) ||
    text.match(/first\s+(\d{1,3})\s*(?:s\b|sec|seconds)/i);
  const n = m ? Number(m[1]) : 0;
  return n >= 3 && n <= VIDEO_WINDOW ? n : null;
}

export interface VideoScan {
  metrics: VideoMetrics;
  /** Contact sheets as JPEG data URLs, in time order. */
  frames: string[];
  /** Text for the model: shot table, flashes, what is on which sheet. */
  summary: string;
  sheets: { first: number; last: number; start: number; end: number }[];
  perSheet: number;
}

/**
 * Reference-video analysis in two ffmpeg passes:
 * 1. every frame of a 160 px proxy → scene score, luma, saturation → cuts, flashes, shots;
 * 2. the chosen frames, decoded in one sequential pass, scaled into a grid with the frame number
 *    and timestamp printed on each tile → up to MAX_SHEETS contact sheets.
 * The model sees every shot (start/mid/end for long ones, so camera moves show) and every flash.
 */
export async function analyzeVideo(a: AssetRow, signal?: AbortSignal, limit?: number | null): Promise<VideoScan> {
  const dir = await tempDir('vstyle-');
  try {
    const src = path.join(dir, 'src.' + ext(a));
    await materialize(a.object_key, src);
    // The user can narrow the look ("前 30 秒") so all tiles land where they care.
    const window = Math.max(0.5, Math.min(a.duration || VIDEO_WINDOW, limit || VIDEO_WINDOW, VIDEO_WINDOW));
    const probe = JSON.parse(
      await run(
        config.ffprobe,
        ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=avg_frame_rate,r_frame_rate', '-of', 'json', src],
        signal,
      ),
    );
    const rate = (v: unknown) => {
      const [x, y] = String(v || '0/1').split('/').map(Number);
      return y ? x / y : 0;
    };
    const fps = rate(probe.streams?.[0]?.avg_frame_rate) || rate(probe.streams?.[0]?.r_frame_rate);
    const log = await run(
      config.ffmpeg,
      [
        '-hide_banner', '-nostats', '-loglevel', 'error',
        '-t', window.toFixed(2),
        '-protocol_whitelist', 'file,pipe',
        '-i', src, '-an',
        '-vf',
        "scale=160:-2,select='gte(scene\\,0)',signalstats," +
          'metadata=print:key=lavfi.scene_score:file=-,' +
          'metadata=print:key=lavfi.signalstats.YAVG:file=-,' +
          'metadata=print:key=lavfi.signalstats.SATAVG:file=-',
        '-f', 'null', '-',
      ],
      signal,
    );
    const stats = parseFrameStats(log);
    const { cuts, flashes } = detectEvents(stats, fps);
    const shots = shotsFrom(stats, cuts, window);
    const layout = sheetLayout(a.width, a.height);
    const perSheet = layout.cols * layout.rows;
    const { tiles, unseen } = planTiles(shots, flashes, perSheet * MAX_SHEETS);
    // Pass 2: render the chosen frames into sheets. Labels are drawn before select so %{n} is the
    // decoder frame number on every ffmpeg version (after select it would be renumbered).
    const pickExpr = tiles.map((t) => `eq(n\\,${t.n})`).join('+') || 'eq(n\\,0)';
    const font = config.font.replace(/\\/g, '/').replace(/:/g, '\\:');
    const sheetPattern = path.join(dir, 'sheet-%02d.jpg');
    const vf = [
      `scale=${layout.tileW}:${layout.tileH}:force_original_aspect_ratio=decrease`,
      `pad=${layout.tileW}:${layout.tileH}:(ow-iw)/2:(oh-ih)/2:color=black`,
      `drawtext=fontfile='${font}':text='F%{n} %{pts\\:hms}':x=4:y=4:fontsize=12:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=3`,
      `select='${pickExpr}'`,
      `tile=${layout.cols}x${layout.rows}:padding=4:margin=4:color=white`,
    ].join(',');
    await run(
      config.ffmpeg,
      ['-hide_banner', '-loglevel', 'error', '-y', '-t', window.toFixed(2), '-protocol_whitelist', 'file,pipe', '-i', src, '-an', '-vf', vf, '-vsync', '0', '-q:v', '5', sheetPattern],
      signal,
    );
    const files = (await readdir(dir)).filter((f) => /^sheet-\d+\.jpg$/.test(f)).sort();
    const frames: string[] = [];
    for (const f of files.slice(0, MAX_SHEETS)) frames.push('data:image/jpeg;base64,' + (await readFile(path.join(dir, f))).toString('base64'));
    const sheets = frames.map((_, i) => {
      const part = tiles.slice(i * perSheet, (i + 1) * perSheet);
      return { first: part[0]?.n ?? 0, last: part[part.length - 1]?.n ?? 0, start: part[0]?.t ?? 0, end: part[part.length - 1]?.t ?? 0 };
    });
    const t = new Map(stats.map((f) => [f.n, f.t]));
    for (const tile of tiles) tile.t = t.get(tile.n) ?? 0;
    for (const sh of sheets) {
      sh.start = t.get(sh.first) ?? 0;
      sh.end = t.get(sh.last) ?? 0;
    }
    const cutTimes = shots.slice(1).map((s) => Math.round(s.start * 100) / 100);
    const lens = shots.map((s) => s.end - s.start).filter((d) => d > 0);
    const metrics: VideoMetrics = {
      analyzed: window,
      duration: a.duration,
      width: a.width,
      height: a.height,
      fps,
      hasAudio: a.has_audio,
      cuts: cutTimes.length,
      avgShot: lens.length ? lens.reduce((x, y) => x + y, 0) / lens.length : window,
      minShot: lens.length ? Math.min(...lens) : window,
      maxShot: lens.length ? Math.max(...lens) : window,
      cutsPerMinute: window > 0 ? (cutTimes.length / window) * 60 : 0,
      frameTimes: tiles.map((x) => x.t),
      cutTimes: cutTimes.slice(0, 120),
      decodedFrames: stats.length,
      flashes: flashes.length,
    };
    return {
      metrics,
      frames,
      summary: scanSummary({ shots, flashes, tiles, unseen, perSheet, fps }),
      sheets,
      perSheet,
    };
  } finally {
    await removeTemp(dir);
  }
}
