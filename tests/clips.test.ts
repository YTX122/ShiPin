import { it, expect, describe } from 'vitest';
import {
  planClips,
  parseClipRanges,
  promptWithoutRanges,
  SEEDANCE_CLIP_LIMITS as L,
} from '../src/shared/clips';
import { presignGet, relayConfig } from '../src/server/relay';

describe('reference clip planning', () => {
  it('reads whole videos by default when they fit', () => {
    expect(planClips([6, 6], '在视频1和视频2之间补一段过渡', L)).toEqual({
      clips: [
        { start: 0, end: 6, how: 'full' },
        { start: 0, end: 6, how: 'full' },
      ],
      total: 12,
    });
  });
  it('uses the ranges written in the prompt', () => {
    const plan = planClips([30, 10], '视频1 第3到8秒，视频2 前5秒，中间补一段', L);
    expect(plan.clips).toEqual([
      { start: 3, end: 8, how: 'prompt' },
      { start: 0, end: 5, how: 'prompt' },
    ]);
    expect(planClips([30, 10], '视频1从20秒开始，视频2的最后4秒', L).clips).toEqual([
      { start: 20, end: 30, how: 'prompt' },
      { start: 6, end: 10, how: 'prompt' },
    ]);
    expect(planClips([30, 10], '第2段 3-6s', L).clips[1]).toEqual({
      start: 3,
      end: 6,
      how: 'prompt',
    });
  });
  it('trims at the seams when the selection is over the limit and the prompt is silent', () => {
    // Earlier clip keeps its ending, later clip keeps its opening.
    expect(planClips([30, 10], '在视频1和视频2之间补一段', L).clips).toEqual([
      { start: 22.5, end: 30, how: 'auto' },
      { start: 0, end: 7.5, how: 'auto' },
    ]);
    // A middle clip keeps its centre; a single clip is treated as "continue from here".
    expect(planClips([30, 10, 6], 'x', L).clips).toEqual([
      { start: 25, end: 30, how: 'auto' },
      { start: 2.5, end: 7.5, how: 'auto' },
      { start: 0, end: 5, how: 'auto' },
    ]);
    expect(planClips([30], '延续视频1', L).clips).toEqual([{ start: 15, end: 30, how: 'auto' }]);
    // Short clips keep everything; the rest of the budget goes to the long one.
    expect(planClips([30, 4], 'x', L)).toMatchObject({
      clips: [
        { start: 19, end: 30 },
        { start: 0, end: 4, how: 'full' },
      ],
      total: 15,
    });
  });
  it('fills only the budget left by explicit ranges', () => {
    expect(planClips([30, 10], '视频1 3-14秒', L).clips).toEqual([
      { start: 3, end: 14, how: 'prompt' },
      { start: 0, end: 4, how: 'auto' },
    ]);
  });
  it('explains what to fix instead of guessing', () => {
    expect(planClips([30, 10, 6, 6], 'x', L).error).toContain('最多 3 段');
    expect(planClips([30], '视频1 第40秒开始', L).error).toContain('超出了视频长度');
    expect(planClips([30], '视频1 第2到3秒', L).error).toContain('至少 2 秒');
    expect(planClips([30, 30], '视频1 0到10秒，视频2 0到10秒', L).error).toContain('超过 15 秒');
    expect(planClips([], 'x', L).error).toBeTruthy();
  });
  it('does not read timestamps as clip numbers and strips ranges from the model prompt', () => {
    expect([...parseClipRanges('视频1第3到8秒的人物').entries()]).toEqual([
      [0, { start: 3, end: 8, text: '第3到8秒' }],
    ]);
    expect(parseClipRanges('视频1里的人物走到视频2的街道').size).toBe(0);
    expect(promptWithoutRanges('视频1 第3到8秒，视频2 前5秒，中间补一段')).toBe(
      '视频1，视频2，中间补一段',
    );
  });
});

describe('relay links', () => {
  it('matches the AWS SigV4 presigned URL example', () => {
    const url = presignGet(
      {
        endpoint: 'https://s3.amazonaws.com',
        region: 'us-east-1',
        bucket: 'examplebucket',
        accessKey: 'AKIAIOSFODNN7EXAMPLE',
        secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        pathStyle: false,
      },
      'test.txt',
      86400,
      new Date('2013-05-24T00:00:00Z'),
    );
    expect(url).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );
  });
  it('requires a complete https configuration', () => {
    const env = {
      RELAY_S3_ENDPOINT: 'https://tos-s3-cn-beijing.volces.com/',
      RELAY_S3_BUCKET: 'b',
      RELAY_S3_ACCESS_KEY: 'a',
      RELAY_S3_SECRET_KEY: 's',
    };
    expect(relayConfig(env)).toMatchObject({ endpoint: 'https://tos-s3-cn-beijing.volces.com' });
    expect(relayConfig({ ...env, RELAY_S3_SECRET_KEY: '' })).toBeNull();
    expect(relayConfig({ ...env, RELAY_S3_ENDPOINT: 'http://127.0.0.1:9000' })).toBeNull();
  });
});
