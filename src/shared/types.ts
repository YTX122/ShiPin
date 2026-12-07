export type VideoService = 'seedance' | 'fal';
export type SeedanceVersion = '1.0' | '2.0' | '2.5';
export type Mode = 'text' | 'image' | 'video';
export type AspectRatio = '16:9' | '9:16' | '1:1' | '4:3' | '3:4' | '21:9' | 'adaptive';
export type Resolution = '480p' | '720p' | '1080p' | '4k';
export type TaskStatus =
  | 'submitting'
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'uncertain';
export interface User {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'user';
  disabled: boolean;
  quota: number;
  reserved: number;
  storage_limit: number;
}
export interface Asset {
  id: string;
  name: string;
  kind: 'video' | 'image' | 'audio';
  mime: string;
  bytes: number;
  duration: number;
  width: number;
  height: number;
  has_audio: boolean;
  source: 'upload' | 'ai' | 'export';
  created_at: string;
}
export interface VideoCapabilities {
  modelId: string;
  input: Mode;
  version?: SeedanceVersion;
  durations: number[];
  resolutions: string[];
  aspectRatios: string[];
  frameRates: number[];
  supportsCancel: boolean;
  // Max reference images (role=reference_image) per request; 0 = not supported.
  referenceImages?: number;
  // Whether first + last frame image-to-video is supported.
  firstLastFrame?: boolean;
  // Video mode: reference video limits (count, total seconds, seconds per clip).
  referenceVideos?: { maxCount: number; maxTotal: number; minEach: number };
}
// How the images of an image-to-video request are used. Volcengine treats these as
// three mutually exclusive request types.
export type ImageRole = 'first_frame' | 'first_last' | 'reference';
export interface GenerationInput {
  mode: Mode;
  prompt: string;
  duration: number;
  aspectRatio: AspectRatio;
  resolution?: Resolution;
  assetId?: string;
  // Ordered image assets. Image mode: frames or references; text mode: optional references.
  assetIds?: string[];
  // Ordered reference videos for video mode. The client sends only assetIds; the server
  // fills start/end from the prompt (default: whole video) and the model limits.
  videoClips?: { assetId: string; start?: number; end?: number }[];
  imageRole?: ImageRole;
  clipStart: number;
  preprocessor: 'depth' | 'pose' | 'canny';
  strength: number;
  consent: boolean;
  // Client-selected video model for this task only. The server validates and snapshots it;
  // clients still cannot choose a provider.
  model?: string;
  // Server snapshots these fields after validation; clients cannot select a provider per request.
  provider?: VideoService;
  modelId?: string;
  seedanceVersion?: SeedanceVersion;
}
export interface VideoTask {
  id: string;
  kind: 'generation' | 'export';
  status: TaskStatus;
  progress: number;
  error: string | null;
  result_asset_id: string | null;
  created_at: string;
  resumable?: boolean;
  input: GenerationInput | TimelineProject;
}
export type TrackKind = 'visual' | 'audio' | 'subtitle';
export interface Track {
  id: string;
  name: string;
  kind: TrackKind;
  muted: boolean;
  /** Whole-track gain, 0–2 (default 1). */
  volume?: number;
  /** Background music: lowered automatically while other audio plays. */
  duck?: boolean;
  locked?: boolean;
}
export type Motion = 'none' | 'zoom-in' | 'zoom-out' | 'pan-left' | 'pan-right';
export interface SubtitleStyle {
  bold?: boolean;
  outline?: number; // stroke width in 1080p pixels, 0–12
  outlineColor?: string;
  box?: boolean; // background bar behind the text
  boxColor?: string;
  boxOpacity?: number; // 0–1
  position?: 'bottom' | 'middle' | 'top';
}
export interface Clip {
  id: string;
  trackId: string;
  assetId?: string;
  start: number;
  duration: number;
  inPoint: number;
  volume: number;
  muted: boolean;
  fit: 'contain' | 'cover';
  scale: number;
  x: number;
  y: number;
  fadeIn: number;
  fadeOut: number;
  transition: 'cut' | 'dissolve' | 'black';
  text?: string;
  fontSize: number;
  color: string;
  /** Playback speed 0.25–4 (default 1). duration is timeline length; source used = duration*speed. */
  speed?: number;
  rotation?: number; // degrees, -180–180
  opacity?: number; // 0–1
  motion?: Motion; // slow zoom / pan over the clip
  motionAmount?: number; // 0.05–0.5, how far the zoom/pan travels
  style?: SubtitleStyle;
}
export interface TimelineProject {
  version: 1;
  name: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
  resolution: '720p' | '1080p';
  fps: 25 | 30;
  tracks: Track[];
  clips: Clip[];
}
export interface ProjectRecord {
  id: string;
  name: string;
  timeline: TimelineProject;
  revision: number;
  updated_at: string;
}
export interface ProviderHealth {
  provider: VideoService;
  providerLabel: string;
  videoInputNotice?: string;
  // Seedance needs public URLs for reference videos; true once the relay bucket is set.
  videoRelayReady?: boolean;
  configured: boolean;
  enabled: boolean;
  verified: false;
  gatewayConfigured: boolean;
  gatewayVideoVerified: false;
  /** The model used when a task does not pick one. */
  modelId?: string;
  /** Every video model the server will accept for a task. Empty = pick the default only. */
  videoModels?: string[];
  capabilities: VideoCapabilities[];
}

export interface VideoServiceSettings {
  provider: VideoService;
  modelId: string;
  /** Models offered in every picker (saved list; the default is always selectable too). */
  models?: string[];
  /** Gateway models the admin unticked; a refresh will not add them back. */
  hiddenModels?: string[];
  seedanceVersion: SeedanceVersion;
  configured: boolean;
  enabled: boolean;
  paused: boolean;
  editable: boolean;
  source: 'memory' | 'saved' | 'environment' | 'none';
  remembered?: boolean;
  verified: false;
}
