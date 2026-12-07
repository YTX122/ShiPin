// Video-to-video reference clips: which part of each selected video is sent.
// Default is the whole video. The user narrows a clip by writing it in the prompt,
// e.g. 「视频1 第3到8秒」「视频2 前5秒」「第3段 最后4秒」「视频1 从12秒开始」.
// When the selection exceeds the model limit and the prompt says nothing, clips are
// trimmed at the seams: earlier clips keep their ending, later clips keep their opening.
export interface ClipLimits {
  maxCount: number;
  maxTotal: number; // seconds across all clips
  minEach: number; // seconds per clip
}
export interface ClipRange {
  start?: number;
  end?: number;
  tail?: number; // last N seconds
  text: string; // the matched phrase, removed from the prompt sent to the model
}
export interface PlannedClip {
  start: number;
  end: number;
  how: 'full' | 'prompt' | 'auto';
}
export interface ClipPlan {
  clips: PlannedClip[];
  total: number;
  error?: string;
}
// Seedance 2.x r2v: up to 3 videos, 15 s in total. 2 s is the shortest useful reference.
export const SEEDANCE_CLIP_LIMITS: ClipLimits = { maxCount: 3, maxTotal: 15, minEach: 2 };

const NUM = '(\\d+(?:\\.\\d+)?)';
const UNIT = '\\s*(?:秒|s|S)';
// 「视频2」「第2段」「第2个视频」. A bare 「第3」 is a timestamp (第3到8秒), not a clip.
const REF = /视频\s*(\d{1,2})|第\s*(\d{1,2})\s*(?:段视频|段|个视频|条视频)/g;
const PATTERNS: [RegExp, (m: RegExpMatchArray) => Omit<ClipRange, 'text'>][] = [
  // 第3到8秒 / 3-8秒 / 3秒到8秒 / 3s~8s
  [
    new RegExp(`第?\\s*${NUM}(?:${UNIT})?\\s*(?:到|至|-|~|－|—)\\s*第?\\s*${NUM}${UNIT}`),
    (m) => ({ start: +m[1], end: +m[2] }),
  ],
  // 最后4秒 / 后4秒 / 末尾4秒
  [new RegExp(`(?:最后|末尾|结尾|后)\\s*${NUM}${UNIT}`), (m) => ({ tail: +m[1] })],
  // 前5秒 / 开头5秒
  [new RegExp(`(?:前|开头)\\s*${NUM}${UNIT}`), (m) => ({ start: 0, end: +m[1] })],
  // 从12秒开始 / 第12秒起 / 12秒以后
  [
    new RegExp(`(?:从|自)?\\s*第?\\s*${NUM}${UNIT}\\s*(?:开始|起|以后|之后)`),
    (m) => ({ start: +m[1] }),
  ],
];
// Ranges the user wrote for each clip, keyed by 0-based clip index.
export function parseClipRanges(prompt: string): Map<number, ClipRange> {
  const out = new Map<number, ClipRange>();
  const refs = [...prompt.matchAll(REF)];
  refs.forEach((r, k) => {
    const index = Number(r[1] ?? r[2]) - 1;
    // First mention that carries a range wins; plain mentions ("视频1里的人物") are skipped.
    if (index < 0 || out.has(index)) return;
    const from = r.index! + r[0].length;
    const next = refs[k + 1]?.index ?? prompt.length;
    // Look only at the text right after "视频N", up to the next clip reference or sentence end.
    const window = prompt.slice(from, Math.min(next, from + 40)).split(/[。；;\n]/)[0];
    for (const [re, build] of PATTERNS) {
      const m = window.match(re);
      if (m) {
        out.set(index, { ...build(m), text: m[0].trim() });
        return;
      }
    }
  });
  return out;
}
// Prompt text for the model: the clips are already cut, so their original timestamps
// would only confuse it. "视频1" itself stays, it names the first reference video.
export function promptWithoutRanges(prompt: string) {
  let text = prompt;
  for (const r of parseClipRanges(prompt).values()) text = text.replace(r.text, '');
  return (
    text
      .replace(/[ \t]+([，,。；;])/g, '$1')
      .replace(/[ \t]{2,}/g, ' ')
      .trim() || prompt
  );
}
const round = (n: number) => Math.round(n * 100) / 100;
const label = (n: number) => `视频${n + 1}`;
export function planClips(durations: number[], prompt: string, limits: ClipLimits): ClipPlan {
  const fail = (error: string): ClipPlan => ({ clips: [], total: 0, error });
  if (!durations.length) return fail('请先添加参考视频');
  if (durations.length > limits.maxCount)
    return fail(
      `最多 ${limits.maxCount} 段参考视频，现在选了 ${durations.length} 段，请移除多余的`,
    );
  const ranges = parseClipRanges(prompt);
  const clips: (PlannedClip & { len: number })[] = [];
  for (const [n, duration] of durations.entries()) {
    const r = ranges.get(n);
    if (!r) {
      clips.push({ start: 0, end: duration, how: 'full', len: duration });
      continue;
    }
    let start = r.tail !== undefined ? Math.max(0, duration - r.tail) : (r.start ?? 0);
    let end = r.tail !== undefined ? duration : (r.end ?? duration);
    if (start >= duration)
      return fail(
        `${label(n)} 只有 ${duration.toFixed(1)} 秒，提示词里的「${r.text}」超出了视频长度`,
      );
    end = Math.min(end, duration);
    if (end <= start) return fail(`${label(n)} 的「${r.text}」结束时间要晚于开始时间`);
    start = round(start);
    end = round(end);
    clips.push({ start, end, how: 'prompt', len: end - start });
  }
  for (const [n, c] of clips.entries())
    if (c.len < limits.minEach - 0.01)
      return fail(`${label(n)} 只取了 ${c.len.toFixed(1)} 秒，每段至少 ${limits.minEach} 秒`);
  const fixed = clips.filter((c) => c.how === 'prompt').reduce((s, c) => s + c.len, 0);
  const free = clips.filter((c) => c.how === 'full');
  let total = fixed + free.reduce((s, c) => s + c.len, 0);
  if (total > limits.maxTotal + 0.01) {
    if (!free.length)
      return fail(
        `提示词里写的片段合计 ${total.toFixed(1)} 秒，超过 ${limits.maxTotal} 秒上限，请缩短范围`,
      );
    const budget = limits.maxTotal - fixed;
    if (budget < free.length * limits.minEach - 0.01)
      return fail(
        `提示词里写的片段已占 ${fixed.toFixed(1)} 秒，剩下的视频分不到每段 ${limits.minEach} 秒，请缩短范围或少选一段`,
      );
    // Share the remaining budget evenly; clips shorter than their share keep everything.
    const sorted = [...free].sort((a, b) => a.len - b.len);
    let left = budget;
    for (const [k, c] of sorted.entries()) {
      const share = Math.floor((left / (sorted.length - k)) * 10) / 10;
      const take = Math.min(c.len, share);
      left -= take;
      if (take >= c.len - 0.01) continue;
      // Trim where the clips meet the generated part: the first clip keeps its ending,
      // the last keeps its opening, a middle one keeps its centre.
      const n = clips.indexOf(c);
      const last = n === clips.length - 1 && clips.length > 1;
      const middle = n > 0 && !last;
      const duration = c.end;
      c.start = round(last ? 0 : middle ? (duration - take) / 2 : duration - take);
      c.end = round(c.start + take);
      c.len = take;
      c.how = 'auto';
    }
    total = clips.reduce((s, c) => s + c.len, 0);
  }
  return {
    clips: clips.map(({ start, end, how }) => ({ start, end, how })),
    total: round(total),
  };
}
