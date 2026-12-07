import { it, expect } from 'vitest';
import { videoVendorOf, videoVendorLabel, videoCapabilitiesFor } from '../src/shared/capabilities';

// The gateway serves three vendors through different data-plane entries; the model name is the
// only thing that identifies which one, so this mapping decides routing and capability display.
it('maps every gateway video model to its vendor', () => {
  expect(videoVendorOf('doubao-seedance-2-5-260628')).toBe('ark');
  expect(videoVendorOf('kling-4.0')).toBe('kling');
  expect(videoVendorOf('kling-4.0-flash')).toBe('kling');
  expect(videoVendorOf('MiniMax-H3')).toBe('minimax');
  expect(videoVendorOf('MiniMax-H3-Max')).toBe('minimax');
  expect(videoVendorOf('MiniMax-H3-Highspeed')).toBe('minimax');
  expect(videoVendorOf('MiniMax-H3-Lite')).toBe('minimax');
  expect(videoVendorLabel('kling-4.0')).toContain('可灵');
  expect(videoVendorLabel('MiniMax-H3')).toContain('MiniMax');
});
it('gives every selectable model a usable text and image capability', () => {
  for (const id of [
    'doubao-seedance-2-5-260628',
    'doubao-seedance-2-0-260128',
    'kling-4.0',
    'kling-4.0-flash',
    'MiniMax-H3',
    'MiniMax-H3-Highspeed',
    'MiniMax-H3-Lite',
    'MiniMax-H3-Max',
  ]) {
    const caps = videoCapabilitiesFor(id, '2.0');
    expect(caps.length, id).toBeGreaterThan(0);
    for (const mode of ['text', 'image'] as const) {
      const c = caps.find((x) => x.input === mode);
      expect(c, `${id} ${mode}`).toBeTruthy();
      expect(c!.durations.length).toBeGreaterThan(0);
      expect(c!.resolutions.length).toBeGreaterThan(0);
      expect(c!.aspectRatios.length).toBeGreaterThan(0);
    }
  }
});
it('keeps kling and minimax resolutions inside their documented classes', () => {
  expect(videoCapabilitiesFor('kling-4.0', '2.0')[0].resolutions).toEqual(['720p', '1080p']);
  expect(videoCapabilitiesFor('MiniMax-H3', '2.0')[0].resolutions).toContain('1080p');
  expect(videoCapabilitiesFor('MiniMax-H3-Lite', '2.0')[0].resolutions).not.toContain('1080p');
});
