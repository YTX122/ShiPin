import { it, expect, describe } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseReply, MAX_SHOTS } from '../src/shared/director';

const cap = {
  model: 'doubao-seedance-2-5-260628',
  durations: [4, 30] as [number, number],
  resolutions: ['480p', '720p', '1080p'],
  referenceImages: 30,
};
const shot = (i: number, extra = {}) => ({ no: i, duration: 4, shot: '近景', camera: '固定', visual: '画面', prompt: `第 ${i} 镜的完整提示词`, ...extra });
const wrap = (json: string) => '说明\n```storyboard\n' + json + '\n```';

describe('storyboards the old parser threw away', () => {
  it('reads the real 22-shot 抖音 remake reply (2026-11-11) that showed 分镜格式没能解析', () => {
    const reply = readFileSync(path.join(__dirname, 'fixtures/reply-22-shots.md'), 'utf8');
    const r = parseReply(reply, cap);
    expect(r.boardError).toBeNull();
    expect(r.storyboard?.title).toBe('赤夜追风');
    expect(r.storyboard?.shots).toHaveLength(22);
    expect(r.trimmed).toBe(0);
    expect(r.style?.keywords).toContain('火焰标题');
  });
  it(`keeps the first ${MAX_SHOTS} shots instead of rejecting a longer board`, () => {
    const r = parseReply(wrap(JSON.stringify({ title: 't', shots: Array.from({ length: MAX_SHOTS + 5 }, (_, i) => shot(i + 1)) })), cap);
    expect(r.storyboard?.shots).toHaveLength(MAX_SHOTS);
    expect(r.trimmed).toBe(5);
  });
  it('keeps "成片保留" seconds only when shorter than the generated clip', () => {
    const r = parseReply(wrap(JSON.stringify({ title: 't', shots: [shot(1, { keep: 0.93 }), shot(2, { keep: 9 }), shot(3, { keep: 'x' })] })), cap);
    expect(r.storyboard?.shots.map((s) => s.keep)).toEqual([0.93, undefined, undefined]);
  });
  it('repairs comments, trailing commas, a nested json fence and curly quotes on keys', () => {
    const messy = `json\n{\n  // 标题\n  “title”: "t", /* 注释 */\n  "shots": [${JSON.stringify(shot(1))},],\n}`;
    const r = parseReply(wrap(messy), cap);
    expect(r.boardError).toBeNull();
    expect(r.storyboard?.shots).toHaveLength(1);
  });
  it('does not touch // inside strings (URLs in prompts)', () => {
    const r = parseReply(wrap(JSON.stringify({ title: 't', shots: [shot(1, { prompt: '参考 https://example.com/a 的构图，红色侧光' })] })), cap);
    expect(r.storyboard?.shots[0].prompt).toContain('https://example.com/a');
  });
  it('says why when it really cannot read the board', () => {
    expect(parseReply(wrap('{"title":"t","shots":[{"prompt":"一个"未转义"的引号"}]}'), cap).boardError).toMatch(/JSON/);
    expect(parseReply(wrap('{"title":"t"}'), cap).boardError).toMatch(/shots/);
    expect(parseReply(wrap('{"title":"t","shots":[{"prompt":"短"}]}'), cap).boardError).toMatch(/提示词/);
  });
});

import { storyboardTimeline } from '../src/shared/director-timeline';
import { cutSeconds, totalSeconds } from '../src/shared/director';
describe('成片保留 in the editor', () => {
  it('trims generated clips to keep seconds and lays shots end to end', () => {
    const r = parseReply(
      wrap(JSON.stringify({ title: 't', shots: [shot(1, { keep: 0.93, caption: '黑场' }), shot(2), shot(3, { keep: 1.5 })] })),
      cap,
    );
    const board = r.storyboard!;
    expect(totalSeconds(board)).toBe(12);
    expect(cutSeconds(board)).toBe(6.43);
    const { timeline } = storyboardTimeline(board, {
      1: { id: '11111111-1111-4111-8111-111111111111', kind: 'video', duration: 4.04 },
      2: { id: '22222222-2222-4222-8222-222222222222', kind: 'video', duration: 4.04 },
    });
    const vids = timeline.clips.filter((c) => c.assetId);
    expect(vids.map((c) => [c.start, c.duration])).toEqual([
      [0, 0.93],
      [0.93, 4.04],
    ]);
    const sub = timeline.clips.find((c) => c.text === '黑场');
    expect(sub?.duration).toBe(0.93);
  });
});
