// Optional speech-to-text for reference videos, so the model also gets the 口播 / lyrics.
// The Zomio gateway has no audio endpoint and its chat models do not take audio, so this uses,
// in order: an OpenAI-compatible /audio/transcriptions endpoint (TRANSCRIBE_URL + TRANSCRIBE_KEY,
// e.g. SiliconFlow SenseVoice, Groq whisper, OpenAI), or local faster-whisper / openai-whisper.
// Neither configured → returns null and the analysis says "画面 only".
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { config } from './config';
import { materialize } from './storage';
import { run, type AssetRow } from './media';
import { tempDir, removeTemp } from './temp';

const g = globalThis as typeof globalThis & {
  zomioWhisper?: Promise<{ cmd: string; pre: string[]; kind: 'faster' | 'openai' } | null>;
  zomioTranscripts?: Map<string, string>;
};
const cache = () => (g.zomioTranscripts ??= new Map());

const PY_FASTER = `
import sys, json
from faster_whisper import WhisperModel
m = WhisperModel(sys.argv[2], device="auto", compute_type="int8")
segs, info = m.transcribe(sys.argv[1], language=None, vad_filter=True, beam_size=1,
  initial_prompt="以下是普通话的句子，请使用简体中文。")
out = [{"start": round(s.start, 1), "text": s.text.strip()} for s in segs]
print(json.dumps({"lang": info.language, "segments": out}, ensure_ascii=False))
`;
const PY_OPENAI = `
import sys, json, whisper
m = whisper.load_model(sys.argv[2])
r = m.transcribe(sys.argv[1], fp16=False, initial_prompt="以下是普通话的句子，请使用简体中文。")
print(json.dumps({"lang": r.get("language"), "segments": [{"start": round(s["start"], 1), "text": s["text"].strip()} for s in r["segments"]]}, ensure_ascii=False))
`;

function localWhisper() {
  return (g.zomioWhisper ??= (async () => {
    if (process.env.TRANSCRIBE === 'off') return null;
    for (const cmd of process.env.PYTHON_PATH ? [process.env.PYTHON_PATH] : ['python', 'py', 'python3'])
      for (const [kind, mod] of [
        ['faster', 'faster_whisper'],
        ['openai', 'whisper'],
      ] as const)
        try {
          await run(cmd, ['-c', `import ${mod}`], AbortSignal.timeout(20000));
          return { cmd, pre: [], kind };
        } catch {}
    return null;
  })());
}

export async function transcriberName(): Promise<string | null> {
  if (process.env.TRANSCRIBE === 'off') return null;
  if (process.env.TRANSCRIBE_URL) return 'API：' + new URL(process.env.TRANSCRIBE_URL).hostname;
  const w = await localWhisper();
  return w ? (w.kind === 'faster' ? 'faster-whisper（本机）' : 'whisper（本机）') : null;
}

const fmt = (segs: { start: number; text: string }[]) =>
  segs
    .filter((s) => s.text)
    .map((s) => `[${s.start.toFixed(1)}s] ${s.text}`)
    .join('\n')
    .slice(0, 6000);

/** "[1.2s] 台词" lines, or null when no transcriber is set up / nothing was said. */
export async function transcribe(a: AssetRow, window: number, signal?: AbortSignal): Promise<string | null> {
  if (!a.has_audio || process.env.TRANSCRIBE === 'off') return null;
  const hit = cache().get(a.id);
  if (hit !== undefined) return hit || null;
  const api = process.env.TRANSCRIBE_URL;
  const local = api ? null : await localWhisper();
  if (!api && !local) return null;
  const dir = await tempDir('asr-');
  try {
    const src = path.join(dir, 'src.' + (a.object_key.split('.').pop() || 'mp4'));
    await materialize(a.object_key, src);
    const wav = path.join(dir, 'a.mp3');
    await run(
      config.ffmpeg,
      ['-hide_banner', '-loglevel', 'error', '-y', '-t', String(window), '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', wav],
      signal,
    );
    let text = '';
    if (api) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(await readFile(wav))], { type: 'audio/mpeg' }), 'audio.mp3');
      form.append('model', process.env.TRANSCRIBE_MODEL || 'whisper-1');
      form.append('response_format', 'verbose_json');
      const r = await fetch(api, {
        method: 'POST',
        headers: process.env.TRANSCRIBE_KEY ? { Authorization: `Bearer ${process.env.TRANSCRIBE_KEY}` } : {},
        body: form,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000),
      });
      if (!r.ok) throw new Error('转写接口 HTTP ' + r.status);
      const d = (await r.json()) as { text?: string; segments?: { start: number; text: string }[] };
      text = d.segments?.length ? fmt(d.segments) : (d.text || '').trim().slice(0, 6000);
    } else if (local) {
      const script = path.join(dir, 'asr.py');
      await writeFile(script, local.kind === 'faster' ? PY_FASTER : PY_OPENAI);
      const out = await run(local.cmd, [...local.pre, script, wav, process.env.WHISPER_MODEL || 'small'], signal);
      const d = JSON.parse(out.trim().split('\n').pop() || '{}') as { segments?: { start: number; text: string }[] };
      text = fmt(d.segments || []);
    }
    cache().set(a.id, text);
    return text || null;
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn('transcribe failed', String((e as Error).message).slice(0, 200));
    return null;
  } finally {
    await removeTemp(dir);
  }
}
