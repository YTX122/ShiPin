import type { SeedanceVersion, VideoCapabilities } from './types';
import { SEEDANCE_CLIP_LIMITS } from './clips';
// Documented candidate contracts; availability requires separate live verification.
export const capabilities: VideoCapabilities[] = [
  {
    modelId: 'fal-ai/ltx-2.3/text-to-video',
    input: 'text',
    durations: [6, 8, 10],
    resolutions: ['1080p'],
    aspectRatios: ['16:9', '9:16'],
    frameRates: [25],
    supportsCancel: true,
  },
  {
    modelId: 'fal-ai/ltx-2.3/image-to-video',
    input: 'image',
    durations: [6, 8, 10],
    resolutions: ['1080p'],
    aspectRatios: ['16:9', '9:16'],
    frameRates: [25],
    supportsCancel: true,
  },
  {
    modelId: 'fal-ai/ltx-2-19b/video-to-video',
    input: 'video',
    durations: [6, 8, 10],
    resolutions: ['auto'],
    aspectRatios: ['source'],
    frameRates: [25],
    supportsCancel: true,
  },
];

// The model field is often filled with the API address by mistake; that silently
// produces "model not enabled" from the gateway, so treat it as no model at all.
export function looksLikeModelId(id: string) {
  return !!id && !/:\/\/|^www\.|\.(cn|com|net|io)(\/|$)|^\/|\/v\d+$/i.test(id.trim());
}
// Prefer the version encoded in the model ID (e.g. doubao-seedance-2-5-260628) over the
// manually selected version, so a mismatched dropdown cannot produce rejected parameters.
export function seedanceVersionOf(modelId: string, fallback: SeedanceVersion): SeedanceVersion {
  const m = modelId.toLowerCase().match(/seedance[-_ ]?(?:pro[-_ ]?)?v?(\d)[-_.](\d)/);
  if (m) {
    const v = `${m[1]}.${m[2]}`;
    if (v === '1.0' || v === '2.0' || v === '2.5') return v;
  }
  if (/seedance[-_ ]?1[-_]/i.test(modelId)) return '1.0';
  return fallback;
}
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
// Gateway contract verified by the user: 2.5 → 480p–1080p, 4–30 s; 2.0 → 480p–4k, 4–15 s;
// Fast / Mini variants → 480p/720p. 2.5 first-frame image-to-video requires ratio=adaptive.
export function seedanceCapabilities(
  modelId: string,
  fallback: SeedanceVersion = '2.0',
): VideoCapabilities[] {
  if (!looksLikeModelId(modelId)) return [];
  const version = seedanceVersionOf(modelId, fallback);
  const light = /fast|mini|lite/i.test(modelId);
  const resolutions = light
    ? ['480p', '720p']
    : version === '2.0'
      ? ['480p', '720p', '1080p', '4k']
      : ['480p', '720p', '1080p'];
  const durations = version === '2.5' ? range(4, 30) : version === '2.0' ? range(4, 15) : [5, 10];
  const ratios = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
  // Volcengine docs: reference images (role=reference_image) 1–30 on 2.5, 1–9 on 2.0 series,
  // none on 1.0. First + last frame: 2.5, 2.0 series and 1.0 pro (not 1.0 pro fast).
  const referenceImages = version === '2.5' ? 30 : version === '2.0' ? 9 : 0;
  const firstLastFrame = !(version === '1.0' && /fast/i.test(modelId));
  const list: VideoCapabilities[] = (['text', 'image'] as const).map((input) => ({
    modelId,
    input,
    version,
    durations,
    resolutions,
    aspectRatios:
      input === 'image' ? (version === '2.5' ? ['adaptive'] : ['adaptive', ...ratios]) : ratios,
    frameRates: [24],
    supportsCancel: true,
    referenceImages,
    firstLastFrame,
  }));
  // Multi-video reference (r2v): 2.x only. Output ratio follows the reference videos;
  // the gateway rejects fixed ratios when it classifies the task as video extension.
  if (version !== '1.0')
    list.push({
      modelId,
      input: 'video',
      version,
      durations,
      resolutions,
      aspectRatios: ['adaptive'],
      frameRates: [24],
      supportsCancel: true,
      referenceVideos: SEEDANCE_CLIP_LIMITS,
    });
  return list;
}
// The gateway serves three video vendors through different data-plane entries: Volcano Ark
// (doubao-*), Kling (kling-*) and MiniMax (MiniMax-*). The model name is what selects the vendor,
// so the family has to be read from the ID before any request is built.
export type VideoVendor = 'ark' | 'kling' | 'minimax';
export function videoVendorOf(modelId: string): VideoVendor {
  if (/^kling/i.test(modelId)) return 'kling';
  if (/^minimax/i.test(modelId)) return 'minimax';
  return 'ark';
}
export function videoVendorLabel(modelId: string) {
  const v = videoVendorOf(modelId);
  return v === 'kling' ? '可灵 Kling' : v === 'minimax' ? 'MiniMax' : '火山方舟';
}
// Kling and MiniMax limits are not published on the gateway's model list. These are the
// documented defaults from its pricing page (Kling default 720p with 1080p on request, MiniMax
// default 768p, H3 reaching 2k) plus a deliberately narrow duration window; anything outside it
// is refused by the gateway with a readable reason rather than silently billed.
export function otherVendorCapabilities(modelId: string): VideoCapabilities[] {
  const vendor = videoVendorOf(modelId);
  const durations = range(5, 10);
  const ratios = ['16:9', '9:16', '1:1'];
  if (vendor === 'kling')
    return (['text', 'image'] as const).map((input) => ({
      modelId,
      input,
      durations,
      resolutions: ['720p', '1080p'],
      aspectRatios: ratios,
      frameRates: [24],
      supportsCancel: true,
      referenceImages: input === 'image' ? 1 : 0,
      firstLastFrame: true,
    }));
  // MiniMax-H3 tops out at 2k; -Lite / -Highspeed and the plain models are 480p/768p class.
  const maxRes = /-H3(-Max)?$/i.test(modelId) ? ['480p', '720p', '1080p'] : ['480p', '720p'];
  return (['text', 'image'] as const).map((input) => ({
    modelId,
    input,
    durations,
    resolutions: maxRes,
    aspectRatios: ratios,
    frameRates: [24],
    supportsCancel: true,
    referenceImages: input === 'image' ? 1 : 0,
    firstLastFrame: true,
  }));
}
// One entry point the rest of the app uses, whichever vendor the configured model belongs to.
export function videoCapabilitiesFor(
  modelId: string,
  fallback: SeedanceVersion = '2.0',
): VideoCapabilities[] {
  if (!modelId) return [];
  return videoVendorOf(modelId) === 'ark'
    ? seedanceCapabilities(modelId, fallback)
    : otherVendorCapabilities(modelId);
}
