import { z } from 'zod';
import { capabilities } from './capabilities';
import { MAX_DURATION } from './timeline';
export const generationBaseSchema = z
  .object({
    mode: z.enum(['text', 'image', 'video']),
    prompt: z.string().trim().min(5, '请至少输入 5 个字').max(4000),
    duration: z.number().int('时长需为整数秒').min(3, '时长至少 3 秒').max(30, '时长最多 30 秒'),
    aspectRatio: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive']),
    resolution: z.enum(['480p', '720p', '1080p', '4k']).optional(),
    assetId: z.string().uuid().optional(),
    assetIds: z.array(z.string().uuid()).max(30, '参考图最多 30 张').optional(),
    // Optional per-task video model. The server only accepts IDs it already knows about.
    model: z.string().trim().max(160).optional(),
    videoClips: z
      .array(z.object({ assetId: z.string().uuid() }))
      .max(8, '参考视频最多 8 段')
      .optional(),
    imageRole: z.enum(['first_frame', 'first_last', 'reference']).optional(),
    clipStart: z.number().min(0).max(MAX_DURATION).default(0),
    preprocessor: z.enum(['depth', 'pose', 'canny']).default('depth'),
    strength: z.number().min(0.1).max(1).default(0.8),
    consent: z.literal(true, '请先同意将素材发送到所选供应商'),
  })
  .refine(
    (v) => v.mode === 'text' || !!v.assetId || !!v.assetIds?.length || !!v.videoClips?.length,
    {
      message: '请选择参考素材',
    },
  );
export const generationSchema = generationBaseSchema.superRefine((v, ctx) => {
  const capability = capabilities.find((c) => c.input === v.mode);
  if (!capability || !capability.durations.includes(v.duration))
    ctx.addIssue({ code: 'custom', path: ['duration'], message: '时长超出当前接口能力' });
  if (v.mode !== 'video' && !capability?.aspectRatios.includes(v.aspectRatio))
    ctx.addIssue({ code: 'custom', path: ['aspectRatio'], message: '比例超出当前接口能力' });
  if (
    (v.assetIds?.length ?? 0) > (v.mode === 'text' ? 0 : 1) ||
    (v.imageRole && v.imageRole !== 'first_frame')
  )
    ctx.addIssue({ code: 'custom', path: ['assetIds'], message: 'fal 通道只支持单张参考图' });
});
const clipSchema = z.object({
  id: z.string().min(1).max(100),
  trackId: z.string().min(1).max(100),
  assetId: z.string().uuid().optional(),
  start: z.number().min(0).max(MAX_DURATION),
  duration: z.number().min(0.04).max(MAX_DURATION),
  inPoint: z
    .number()
    .min(0)
    .max(MAX_DURATION * 4),
  volume: z.number().min(0).max(1),
  muted: z.boolean(),
  fit: z.enum(['contain', 'cover']),
  scale: z.number().min(0.1).max(4),
  x: z.number().min(-2).max(2),
  y: z.number().min(-2).max(2),
  fadeIn: z.number().min(0).max(10),
  fadeOut: z.number().min(0).max(10),
  transition: z.enum(['cut', 'dissolve', 'black']),
  text: z.string().max(2000).optional(),
  fontSize: z.number().min(12).max(160),
  color: z.string().regex(/^#[a-fA-F0-9]{6}$/),
  speed: z.number().min(0.25).max(4).optional(),
  rotation: z.number().min(-180).max(180).optional(),
  opacity: z.number().min(0).max(1).optional(),
  motion: z.enum(['none', 'zoom-in', 'zoom-out', 'pan-left', 'pan-right']).optional(),
  motionAmount: z.number().min(0.05).max(0.5).optional(),
  style: z
    .object({
      bold: z.boolean().optional(),
      outline: z.number().min(0).max(12).optional(),
      outlineColor: z
        .string()
        .regex(/^#[a-fA-F0-9]{6}$/)
        .optional(),
      box: z.boolean().optional(),
      boxColor: z
        .string()
        .regex(/^#[a-fA-F0-9]{6}$/)
        .optional(),
      boxOpacity: z.number().min(0).max(1).optional(),
      position: z.enum(['bottom', 'middle', 'top']).optional(),
    })
    .strict()
    .optional(),
});
export const timelineSchema = z
  .object({
    version: z.literal(1),
    name: z.string().trim().min(1).max(100),
    aspectRatio: z.enum(['16:9', '9:16', '1:1']),
    resolution: z.enum(['720p', '1080p']),
    fps: z.union([z.literal(25), z.literal(30)]),
    tracks: z
      .array(
        z.object({
          id: z.string().min(1).max(100),
          name: z.string().max(60),
          kind: z.enum(['visual', 'audio', 'subtitle']),
          muted: z.boolean(),
          volume: z.number().min(0).max(2).optional(),
          duck: z.boolean().optional(),
          locked: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(12),
    clips: z.array(clipSchema).max(500),
  })
  .superRefine((p, ctx) => {
    const ids = new Set(p.tracks.map((t) => t.id));
    if (ids.size !== p.tracks.length || new Set(p.clips.map((c) => c.id)).size !== p.clips.length)
      ctx.addIssue({ code: 'custom', message: '轨道或片段 ID 重复' });
    for (const c of p.clips) {
      if (!ids.has(c.trackId) || c.start + c.duration > MAX_DURATION + 0.001)
        ctx.addIssue({ code: 'custom', message: '轨道不存在或时间线超过 30 分钟' });
      const t = p.tracks.find((t) => t.id === c.trackId);
      if (t?.kind === 'subtitle' ? !c.text : !c.assetId)
        ctx.addIssue({ code: 'custom', message: '片段缺少素材或字幕内容' });
      if (c.fadeIn > c.duration || c.fadeOut > c.duration)
        ctx.addIssue({ code: 'custom', message: '淡入淡出不能长于片段' });
    }
  });
