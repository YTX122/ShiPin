// Timeline previews: a horizontal strip of video thumbnails and a compact audio waveform.
// Generated once per asset on first request, cached next to the media in data/previews.
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from './config';
import { materialize } from './storage';
import { run, type AssetRow } from './media';
import { tempDir, removeTemp } from './temp';
export const STRIP_FRAMES = 40;
export const STRIP_HEIGHT = 72;
export const WAVE_POINTS = 1200;
const cacheDir = () => path.join(config.dataDir, 'previews');
const cached = async (file: string) => stat(file).then(() => true).catch(() => false);
// One generation per asset at a time; concurrent requests share the same promise.
const pending = new Map<string, Promise<Buffer>>();
function once(key: string, make: () => Promise<Buffer>) {
  let p = pending.get(key);
  if (!p) {
    p = make().finally(() => pending.delete(key));
    pending.set(key, p);
  }
  return p;
}
/** JPEG strip: STRIP_FRAMES thumbnails side by side, evenly spaced through the video. */
export async function thumbnailStrip(a: AssetRow): Promise<Buffer> {
  const out = path.join(cacheDir(), `${a.id}-strip.jpg`);
  if (await cached(out)) return readFile(out);
  return once(out, async () => {
    await mkdir(cacheDir(), { recursive: true });
    const dir = await tempDir('strip-');
    try {
      const src = path.join(dir, 'src.' + (a.object_key.split('.').pop() || 'mp4'));
      await materialize(a.object_key, src);
      const tw = Math.max(2, Math.round((STRIP_HEIGHT * (a.width || 16)) / (a.height || 9) / 2) * 2);
      const frames = a.kind === 'image' ? 1 : STRIP_FRAMES;
      // Input-side seeks per frame: fast on long files (no full decode).
      const args = ['-hide_banner', '-loglevel', 'error', '-y'];
      for (let i = 0; i < frames; i++) {
        const at = a.kind === 'image' ? 0 : ((i + 0.5) / frames) * Math.max(0.1, a.duration - 0.1);
        if (a.kind !== 'image') args.push('-ss', at.toFixed(3));
        args.push('-protocol_whitelist', 'file,pipe', '-i', src);
      }
      const scaled = Array.from(
        { length: frames },
        (_, i) => `[${i}:v]scale=${tw}:${STRIP_HEIGHT}:force_original_aspect_ratio=decrease,pad=${tw}:${STRIP_HEIGHT}:(ow-iw)/2:(oh-ih)/2,setsar=1[t${i}]`,
      );
      const stack =
        frames === 1
          ? '[t0]null[o]'
          : Array.from({ length: frames }, (_, i) => `[t${i}]`).join('') + `hstack=inputs=${frames}[o]`;
      const file = path.join(dir, 'strip.jpg');
      await run(config.ffmpeg, [
        ...args,
        '-filter_complex',
        scaled.join(';') + ';' + stack,
        '-map',
        '[o]',
        '-frames:v',
        '1',
        '-q:v',
        '6',
        file,
      ]);
      const data = await readFile(file);
      await writeFile(out, data);
      return data;
    } finally {
      await removeTemp(dir);
    }
  });
}
/** Peak envelope: WAVE_POINTS bytes (0–255), one per equal slice of the audio. */
export async function waveform(a: AssetRow): Promise<Buffer> {
  const out = path.join(cacheDir(), `${a.id}-wave.bin`);
  if (await cached(out)) return readFile(out);
  return once(out, async () => {
    await mkdir(cacheDir(), { recursive: true });
    const dir = await tempDir('wave-');
    try {
      const src = path.join(dir, 'src.' + (a.object_key.split('.').pop() || 'mp4'));
      await materialize(a.object_key, src);
      // 2 kHz mono 16-bit is plenty for a visual envelope and streams quickly.
      const pcm: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        const p = spawn(
          config.ffmpeg,
          ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', src, '-vn', '-ac', '1', '-ar', '2000', '-f', 's16le', '-'],
          { windowsHide: true, signal: AbortSignal.timeout(300000) },
        );
        p.stdout.on('data', (d: Buffer) => pcm.push(d));
        p.on('error', reject);
        p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('waveform failed'))));
      });
      const raw = Buffer.concat(pcm);
      const samples = Math.floor(raw.length / 2);
      const peaks = Buffer.alloc(WAVE_POINTS);
      let max = 1;
      const vals = new Float64Array(WAVE_POINTS);
      for (let i = 0; i < WAVE_POINTS; i++) {
        const from = Math.floor((i / WAVE_POINTS) * samples);
        const to = Math.max(from + 1, Math.floor(((i + 1) / WAVE_POINTS) * samples));
        let peak = 0;
        for (let j = from; j < to && j < samples; j++) peak = Math.max(peak, Math.abs(raw.readInt16LE(j * 2)));
        vals[i] = peak;
        max = Math.max(max, peak);
      }
      // sqrt keeps quiet passages visible next to loud ones.
      for (let i = 0; i < WAVE_POINTS; i++) peaks[i] = Math.round(Math.sqrt(vals[i] / max) * 255);
      await writeFile(out, peaks);
      return peaks;
    } finally {
      await removeTemp(dir);
    }
  });
}
