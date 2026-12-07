import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config';
import { materialize, diskSpace } from './storage';
import { ownedAsset, probe } from './media';
import { tempDir } from './temp';
import { dimensions, duration, sourceSpan, MAX_DURATION } from '../shared/timeline';
import type { TimelineProject, Clip, Track } from '../shared/types';
import { need } from './errors';
const n = (v: number) => Math.round(v * 10000) / 10000;
function escaped(p: string) {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}
const AF = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';
export function fades(c: Clip) {
  return {
    fi: Math.min(c.duration, Math.max(c.fadeIn, c.transition !== 'cut' ? 0.4 : 0)),
    fo: Math.min(c.duration, Math.max(c.fadeOut, c.transition === 'black' ? 0.4 : 0)),
  };
}
/** atempo only accepts 0.5–100 per instance; chain it for 0.25–4. */
export function atempo(speed: number) {
  const parts: string[] = [];
  let s = speed;
  while (s < 0.5) {
    parts.push('atempo=0.5');
    s /= 0.5;
  }
  while (s > 2) {
    parts.push('atempo=2');
    s /= 2;
  }
  if (Math.abs(s - 1) > 1e-4) parts.push(`atempo=${n(s)}`);
  return parts.join(',');
}
/** Slow zoom / pan over the clip ("Ken Burns"), as a zoompan expression on a 2× canvas. */
function motionFilter(c: Clip, w: number, h: number, fps: number) {
  const m = c.motion || 'none';
  if (m === 'none') return '';
  const a = c.motionAmount ?? 0.15;
  const frames = Math.max(1, Math.round(c.duration * fps) - 1);
  const p = `(on/${frames})`;
  const z =
    m === 'zoom-in' ? `1+${n(a)}*${p}` : m === 'zoom-out' ? `${n(1 + a)}-${n(a)}*${p}` : `${n(1 + a)}`;
  const x =
    m === 'pan-left'
      ? `(iw-iw/zoom)*(1-${p})`
      : m === 'pan-right'
        ? `(iw-iw/zoom)*${p}`
        : '(iw-iw/zoom)/2';
  return `,scale=${w * 2}:${h * 2},zoompan=z='${z}':x='${x}':y='(ih-ih/zoom)/2':d=1:s=${w}x${h}:fps=${fps},format=rgba`;
}
/** Subtitle vertical anchor for drawtext: bottom / middle / top, plus manual offset. */
function subtitleY(c: Clip) {
  const pos = c.style?.position || 'bottom';
  const base = pos === 'top' ? 'h*0.12' : pos === 'middle' ? 'h*0.5' : 'h*0.85';
  return `${base}-text_h/2+${n(c.y)}*h`;
}
const hex = (c: string, alpha = 1) => c.replace('#', '0x') + (alpha < 1 ? '@' + n(alpha) : '');
export interface RenderResult {
  file: string;
  dir: string;
}
/**
 * Render a timeline to an MP4 file on disk. The caller owns `dir` and must remove it.
 * Every clip seeks on the input side (-ss before -i), so a 30-minute source starts instantly.
 */
export async function renderTimelineToFile(
  userId: string,
  p: TimelineProject,
  progress: (n: number) => void,
  signal?: AbortSignal,
): Promise<RenderResult> {
  const length = duration(p);
  need(length > 0 && length <= MAX_DURATION + 0.001, 400, '时间线为空或超过 30 分钟');
  // Space needed = local copies of every source used + the output (~1.6 MB/s at 1080p) + margin.
  const sources = new Set(p.clips.filter((c) => c.assetId).map((c) => c.assetId!));
  let sourceBytes = 0;
  for (const aid of sources) sourceBytes += (await ownedAsset(userId, aid)).bytes;
  const rate = p.resolution === '1080p' ? 1.6 : 0.8;
  const needed = sourceBytes + length * rate * 1024 * 1024 * 1.5 + 256 * 1024 * 1024;
  const free = await diskSpace();
  need(
    free > needed,
    507,
    `磁盘空间不够导出：大约需要 ${(needed / 1024 ** 3).toFixed(1)} GB，现在只剩 ${(free / 1024 ** 3).toFixed(1)} GB。清理一些文件或删掉不用的素材后再试`,
  );
  const dir = await tempDir('render-');
  try {
    return await renderInto(dir, userId, p, length, progress, signal);
  } catch (e) {
    await (await import('./temp')).removeTemp(dir).catch(() => {});
    throw e;
  }
}
async function renderInto(
  dir: string,
  userId: string,
  p: TimelineProject,
  length: number,
  progress: (n: number) => void,
  signal?: AbortSignal,
): Promise<RenderResult> {
  const { width: w, height: h } = dimensions(p);
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  const filters = [
    `color=c=0x111318:s=${w}x${h}:r=${p.fps}:d=${n(length)},format=rgba[base]`,
    `anullsrc=r=48000:cl=stereo,atrim=duration=${n(length)},${AF}[silence]`,
  ];
  let visual = 'base';
  const voice: string[] = []; // audio that should push music down
  const music: string[] = []; // audio on tracks marked "duck"
  let input = 0;
  const clips: { c: Clip; t: Track }[] = p.tracks.flatMap((t) =>
    p.clips
      .filter((c) => c.trackId === t.id)
      .sort((a, b) => a.start - b.start)
      .map((c) => ({ c, t })),
  );
  // One local copy per asset, however many clips use it.
  const files = new Map<string, string>();
  for (const { c, t } of clips) {
    if (t.kind === 'subtitle') continue;
    const a = await ownedAsset(userId, c.assetId!);
    let file = files.get(a.id);
    if (!file) {
      file = path.join(dir, `asset-${files.size}.` + a.object_key.split('.').pop());
      await materialize(a.object_key, file);
      files.set(a.id, file);
    }
    const speed = c.speed ?? 1;
    const span = sourceSpan(c);
    if (a.kind === 'image')
      args.push('-loop', '1', '-framerate', String(p.fps), '-t', String(n(c.duration + 0.1)));
    else args.push('-ss', String(n(c.inPoint)), '-t', String(n(span + 0.1)));
    args.push('-protocol_whitelist', 'file,pipe', '-i', file);
    const index = input++;
    const { fi, fo } = fades(c);
    if (t.kind === 'visual' && a.kind !== 'audio') {
      const fit =
        c.fit === 'cover'
          ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
          : `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black@0`;
      const scale =
        Math.abs(c.scale - 1) > 1e-4
          ? `,scale=trunc(iw*${n(c.scale)}/2)*2:trunc(ih*${n(c.scale)}/2)*2`
          : '';
      const rot = c.rotation ? n((c.rotation * Math.PI) / 180) : 0;
      const rotate = rot ? `,rotate=${rot}:ow=rotw(${rot}):oh=roth(${rot}):c=none` : '';
      const opacity = c.opacity !== undefined && c.opacity < 1 ? `,colorchannelmixer=aa=${n(c.opacity)}` : '';
      filters.push(
        `[${index}:v]setpts=(PTS-STARTPTS)/${n(speed)},fps=${p.fps},trim=duration=${n(c.duration)},setpts=PTS-STARTPTS,format=rgba,${fit}${motionFilter(c, w, h, p.fps)}${scale}${rotate}${opacity}${fi ? `,fade=t=in:st=0:d=${n(fi)}:alpha=1` : ''}${fo ? `,fade=t=out:st=${n(c.duration - fo)}:d=${n(fo)}:alpha=1` : ''},setpts=PTS+${n(c.start)}/TB[v${index}]`,
      );
      const next = `layer${index}`;
      filters.push(
        `[${visual}][v${index}]overlay=x=(W-w)/2+${n(c.x)}*W:y=(H-h)/2+${n(c.y)}*H:eof_action=pass:repeatlast=0:enable='gte(t,${n(c.start)})*lt(t,${n(c.start + c.duration)})'[${next}]`,
      );
      visual = next;
    }
    if (a.has_audio && !c.muted && !t.muted && a.kind !== 'image') {
      const gain = c.volume * (t.volume ?? 1);
      const tempo = atempo(speed);
      filters.push(
        `[${index}:a]asetpts=PTS-STARTPTS${tempo ? ',' + tempo : ''},atrim=duration=${n(c.duration)},asetpts=PTS-STARTPTS,${AF},volume=${n(gain)}${fi ? `,afade=t=in:st=0:d=${n(fi)}` : ''}${fo ? `,afade=t=out:st=${n(c.duration - fo)}:d=${n(fo)}` : ''},adelay=${Math.round(c.start * 1000)}|${Math.round(c.start * 1000)},apad=whole_dur=${n(length)}[a${index}]`,
      );
      (t.duck ? music : voice).push(`a${index}`);
    }
  }
  let sub = 0;
  for (const { c, t } of clips) {
    if (t.kind !== 'subtitle') continue;
    const file = path.join(dir, `subtitle-${sub}.txt`);
    await writeFile(file, c.text || '', 'utf8');
    const { fi, fo } = fades(c);
    const st = c.style || {};
    const alpha = `min(1,min(${fi ? `(t-${n(c.start)})/${n(fi)}` : '1'},${fo ? `(${n(c.start + c.duration)}-t)/${n(fo)}` : '1'}))`;
    const font = st.bold ? config.font.replace(/Regular/i, 'Bold') : config.font;
    const k = h / 1080;
    const outline = st.outline ?? 2;
    const box = st.box
      ? `:box=1:boxcolor=${hex(st.boxColor || '#000000', st.boxOpacity ?? 0.55)}:boxborderw=${Math.round(14 * k)}`
      : '';
    const next = `sub${sub++}`;
    filters.push(
      `[${visual}]drawtext=fontfile='${escaped(font)}':textfile='${escaped(file)}':expansion=none:fontsize=${n(c.fontSize * k)}:fontcolor=${hex(c.color)}:borderw=${n(outline * k)}:bordercolor=${hex(st.outlineColor || '#000000', 0.8)}${box}:x=(w-text_w)/2+${n(c.x)}*w:y=${subtitleY(c)}:alpha='${alpha}':enable='gte(t,${n(c.start)})*lt(t,${n(c.start + c.duration)})'[${next}]`,
    );
    visual = next;
  }
  // Music ducking: everything not on a "duck" track is the key that lowers the music.
  let mixInputs = ['silence', ...voice];
  if (music.length) {
    filters.push(
      music.map((m) => `[${m}]`).join('') +
        `amix=inputs=${music.length}:normalize=0:duration=longest,${AF}[musicbus]`,
    );
    if (voice.length) {
      filters.push(
        voice.map((v) => `[${v}]`).join('') +
          `amix=inputs=${voice.length}:normalize=0:duration=longest,${AF},asplit=2[voicebus][voicekey]`,
      );
      filters.push(
        `[musicbus][voicekey]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=400:makeup=1[ducked]`,
      );
      mixInputs = ['silence', 'voicebus', 'ducked'];
    } else mixInputs = ['silence', 'musicbus'];
  }
  filters.push(
    mixInputs.map((a) => `[${a}]`).join('') +
      `amix=inputs=${mixInputs.length}:normalize=0:duration=first,alimiter=limit=0.95[aout]`,
  );
  filters.push(`[${visual}]format=yuv420p[vout]`);
  const script = path.join(dir, 'filters.txt');
  await writeFile(script, filters.join(';\n'));
  const out = path.join(dir, 'output.mp4');
  args.push(
    '-filter_complex_script',
    script,
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-t',
    String(n(length)),
    '-r',
    String(p.fps),
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '21',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    '-threads',
    '2',
    '-filter_complex_threads',
    '1',
    '-progress',
    'pipe:1',
    out,
  );
  await new Promise<void>((resolve, reject) => {
    const child = spawn(config.ffmpeg, args, { windowsHide: true, signal });
    let err = '';
    child.stderr.on('data', (d) => (err = (err + String(d)).slice(-10000)));
    child.stdout.on('data', (d) => {
      for (const m of String(d).matchAll(/out_time_us=(\d+)/g))
        progress(Math.min(98, Math.floor((Number(m[1]) / 1e6 / length) * 100)));
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error('编码失败：' + err.slice(-400))),
    );
  });
  const meta = await probe(out);
  need(
    meta.width === w && meta.height === h && Math.abs(meta.duration - length) < 0.3,
    500,
    '导出媒体校验失败',
  );
  return { file: out, dir };
}
/** Buffer variant kept for scripts and tests that render short timelines. */
export async function renderTimeline(
  userId: string,
  p: TimelineProject,
  progress: (n: number) => void,
  signal?: AbortSignal,
) {
  const { file, dir } = await renderTimelineToFile(userId, p, progress, signal);
  try {
    return await (await import('node:fs/promises')).readFile(file);
  } finally {
    await (await import('./temp')).removeTemp(dir);
  }
}
