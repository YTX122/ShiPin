import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
process.env.RUNTIME_MODE = 'local';
process.env.DATA_DIR = path.resolve('data/media-check-' + Date.now());
process.env.ENABLE_PAID_GENERATION = 'false';
process.env.FAL_KEY = '';
const { db, id, now } = await import('../src/server/db');
const { config } = await import('../src/server/config');
const { createAsset, run, probe } = await import('../src/server/media');
const { renderTimeline } = await import('../src/server/render');
const { emptyTimeline } = await import('../src/shared/timeline');
const { initStorage } = await import('../src/server/storage');
const out = path.resolve('test-results/media');
await mkdir(out, { recursive: true });
const uid = id();
const d = await db();
await d.query(
  'INSERT INTO users(id,email,name,password_hash,role,created_at) VALUES($1,$2,$3,$4,$5,$6)',
  [uid, 'media-check@example.test', '本地素材验收', 'no-login-password', 'user', now()],
);
await initStorage();
const source = path.join(out, 'local-test-pattern.mp4');
await run(config.ffmpeg, [
  '-v',
  'error',
  '-y',
  '-f',
  'lavfi',
  '-i',
  'testsrc2=size=640x360:rate=30',
  '-f',
  'lavfi',
  '-i',
  'sine=frequency=440:sample_rate=48000',
  '-t',
  '2',
  '-c:v',
  'libx264',
  '-pix_fmt',
  'yuv420p',
  '-c:a',
  'aac',
  source,
]);
const image = path.join(out, 'local-still.png');
await run(config.ffmpeg, [
  '-v',
  'error',
  '-y',
  '-f',
  'lavfi',
  '-i',
  'color=c=orange:s=240x240',
  '-frames:v',
  '1',
  image,
]);
const a = await createAsset(uid, '本地测试色条（非 AI）.mp4', await readFile(source), 'upload');
const img = await createAsset(uid, '本地测试静帧.png', await readFile(image), 'upload');
const base = {
  inPoint: 0,
  volume: 0.5,
  muted: false,
  fit: 'contain' as const,
  scale: 1,
  x: 0,
  y: 0,
  fadeIn: 0,
  fadeOut: 0,
  transition: 'cut' as const,
  fontSize: 62,
  color: '#ffffff',
};
const p = emptyTimeline();
p.name = '多轨本地素材验证';
p.tracks.push({ id: 'visual-2', name: '画面叠加', kind: 'visual', muted: false });
p.clips = [
  {
    ...base,
    id: id(),
    assetId: a.id,
    trackId: 'visual-1',
    start: 0,
    duration: 2,
    fadeIn: 0.15,
    fadeOut: 0.15,
  },
  {
    ...base,
    id: id(),
    assetId: img.id,
    trackId: 'visual-2',
    start: 0.8,
    duration: 1,
    scale: 0.22,
    x: 0.3,
    y: -0.2,
    transition: 'dissolve',
  },
  {
    ...base,
    id: id(),
    assetId: a.id,
    trackId: 'audio-1',
    start: 0.2,
    duration: 1.6,
    inPoint: 0.2,
    volume: 0.2,
    fadeIn: 0.1,
    fadeOut: 0.1,
  },
  {
    ...base,
    id: id(),
    trackId: 'subtitle-1',
    start: 0.1,
    duration: 1.8,
    text: "本地验收：字幕 '测试' 100% \n多轨叠加 · 非 AI 生成",
    fadeIn: 0.1,
    fadeOut: 0.1,
  },
];
const report: unknown[] = [];
for (const [ratio, res, fps] of [
  ['16:9', '720p', 25],
  ['9:16', '1080p', 30],
  ['1:1', '720p', 30],
] as const) {
  p.aspectRatio = ratio;
  p.resolution = res;
  p.fps = fps;
  let progress = 0;
  const data = await renderTimeline(uid, p, (v) => (progress = Math.max(progress, v)));
  const file = path.join(out, `export-${ratio.replace(':', 'x')}-${res}-${fps}.mp4`);
  await writeFile(file, data);
  const meta = await probe(file);
  const streams = JSON.parse(
    await run(config.ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', file]),
  ).streams;
  const video = streams.find((stream: { codec_type: string }) => stream.codec_type === 'video');
  const audio = streams.find((stream: { codec_type: string }) => stream.codec_type === 'audio');
  const [num, den] = video.avg_frame_rate.split('/').map(Number);
  if (video.codec_name !== 'h264' || audio?.codec_name !== 'aac' || num / den !== fps)
    throw new Error('Codec/frame rate verification failed');

  await run(config.ffmpeg, ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-']);
  await run(config.ffmpeg, [
    '-v',
    'error',
    '-y',
    '-ss',
    '1.2',
    '-i',
    file,
    '-frames:v',
    '1',
    file + '.png',
  ]);
  report.push({
    file,
    bytes: data.length,
    ...meta,
    progress,
    frameRate: num / den,
    videoCodec: video.codec_name,
    audioCodec: audio.codec_name,
  });
  console.log('VERIFIED', path.basename(file), JSON.stringify(meta));
}
const abort = new AbortController();
abort.abort();
let cancelled = false;
try {
  await renderTimeline(uid, p, () => {}, abort.signal);
} catch {
  cancelled = true;
}
if (!cancelled) throw new Error('Export did not honor cancellation');
report.push({ cancellation: 'passed', source: 'FFmpeg local test pattern, not AI output' });
await writeFile(path.join(out, 'verification.json'), JSON.stringify(report, null, 2));
console.log('Media verification complete; no external network or paid generation.');
process.exit(0);
