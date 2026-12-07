'use client';
// Right-hand panel of AI 编导: the current storyboard, editable, with per-shot generation
// (through the normal task queue and quota) and import into the editor.
import { useState, useEffect, useRef } from 'react';
import {
  Clapperboard,
  Sparkles,
  Copy,
  ArrowUpRight,
  Film,
  Clock3,
  LoaderCircle,
  CheckCircle2,
  AlertCircle,
  Hourglass,
  Wand2,
} from 'lucide-react';
import type { Asset, VideoTask, ProviderHealth, ProjectRecord } from '@/shared/types';
import {
  shotInput,
  shotKey,
  storyboardText,
  totalSeconds,
  cutSeconds,
  type DirectorMessage,
  type DirectorAttachment,
  type Shot,
  type Storyboard,
} from '@/shared/director';
import { storyboardTimeline } from '@/shared/director-timeline';
import { api, mediaUrl, ApiError } from './client';

const ACTIVE = ['queued', 'submitting', 'running', 'cancelling'];

export default function StoryboardPanel({
  message,
  versions,
  onFocus,
  refImages,
  tasks,
  assets,
  health,
  availableQuota,
  onPatch,
  onSeed,
  onOpenProject,
  onRefresh,
  notify,
}: {
  message: DirectorMessage | null;
  versions: DirectorMessage[];
  onFocus: (id: string) => void;
  refImages: DirectorAttachment[];
  tasks: VideoTask[];
  assets: Asset[];
  health: ProviderHealth | null;
  availableQuota: number;
  onPatch: (
    id: string,
    patch: { storyboard?: Storyboard; shotTasks?: Record<string, string> },
  ) => Promise<void>;
  onSeed: (prompt: string) => void;
  onOpenProject: (p: ProjectRecord) => void;
  onRefresh: () => Promise<void>;
  notify: (s: string) => void;
}) {
  const board = message?.storyboard || null;
  const cap = (health?.capabilities || []).find((c) => c.input === 'text');
  const canGenerate = !!(health?.configured && health.enabled && cap);
  const [confirm, setConfirm] = useState<number[] | null>(null);
  const [consent, setConsent] = useState(false);
  const [queue, setQueue] = useState<number[]>([]);
  const [submitting, setSubmitting] = useState<number | null>(null);
  const busy = useRef(false);
  // The queue belongs to one storyboard; switching versions drops it.
  useEffect(() => {
    setQueue([]);
  }, [message?.id]);

  const taskOf = (no: number) => tasks.find((t) => t.id === message?.shotTasks?.[String(no)]);
  const resultOf = (no: number) => {
    const t = taskOf(no);
    return t?.status === 'succeeded' && t.result_asset_id
      ? assets.find((a) => a.id === t.result_asset_id)
      : undefined;
  };
  // Same rule as the server: anything not finished counts against the 3-task limit.
  const activeCount = tasks.filter(
    (t) => t.kind === 'generation' && [...ACTIVE, 'uncertain'].includes(t.status),
  ).length;

  async function submit(no: number): Promise<'ok' | 'busy' | 'fail'> {
    if (!board || !message || !cap) return 'fail';
    const shot = board.shots.find((s) => s.no === no);
    if (!shot) return 'fail';
    const prev = taskOf(no);
    if (prev && ACTIVE.includes(prev.status)) return 'ok';
    const refs = shot.refs
      .map((n) => refImages[n - 1]?.assetId)
      .filter((x): x is string => !!x && assets.some((a) => a.id === x));
    // A finished or failed earlier attempt means the user wants a new take: new key.
    const key = shotKey(message.id, shot, prev ? Date.now() : 0);
    setSubmitting(no);
    try {
      const r = await api<{ task: VideoTask }>('tasks', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify({ kind: 'generation', input: shotInput(board, shot, cap, refs) }),
      });
      await onPatch(message.id, { shotTasks: { [String(no)]: r.task.id } });
      return 'ok';
    } catch (e) {
      if (e instanceof ApiError && e.status === 429) return 'busy';
      notify(`镜头 ${no}：${(e as Error).message}`);
      return 'fail';
    } finally {
      setSubmitting(null);
    }
  }
  // Feed queued shots into the task queue as slots free up (the server allows 3 at a time).
  useEffect(() => {
    if (!queue.length || busy.current || activeCount >= 3) return;
    busy.current = true;
    const [next, ...rest] = queue;
    void submit(next).then(async (r) => {
      busy.current = false;
      if (r !== 'busy') setQueue(rest);
      // Server says it is still full: try again shortly even if our counts disagree.
      else setTimeout(() => setQueue((q) => [...q]), 8000);
      await onRefresh();
    });
  }, [queue, activeCount]);

  async function start(nos: number[]) {
    setConfirm(null);
    setConsent(false);
    setQueue((q) => [...q, ...nos.filter((n) => !q.includes(n))]);
    notify(
      nos.length > 1 ? `已加入 ${nos.length} 镜，最多同时生成 3 镜，其余会自动排队` : '已提交生成',
    );
  }
  async function saveShot(shot: Shot, patch: Partial<Shot>) {
    if (!board || !message) return;
    const next = {
      ...board,
      shots: board.shots.map((s) => (s.no === shot.no ? { ...s, ...patch } : s)),
    };
    try {
      await onPatch(message.id, { storyboard: next });
    } catch (e) {
      notify((e as Error).message);
    }
  }
  async function toEditor() {
    if (!board) return;
    const results = Object.fromEntries(board.shots.map((s) => [s.no, resultOf(s.no)]));
    const { timeline, placed, missing } = storyboardTimeline(board, results);
    if (!timeline.clips.length) {
      notify('还没有生成好的镜头，也没有台词或花字可以放进时间线。先生成几镜再导入。');
      return;
    }
    try {
      const r = await api<{ project: ProjectRecord }>('projects', {
        method: 'POST',
        body: JSON.stringify({ timeline }),
      });
      onOpenProject(r.project);
      notify(
        missing.length
          ? `已导入 ${placed} 镜画面和字幕；镜头 ${missing.join('、')} 还没生成，只放了字幕占位`
          : `已把 ${placed} 镜按顺序放进时间线，台词和花字在字幕轨`,
      );
    } catch (e) {
      notify((e as Error).message);
    }
  }
  if (!board || !message)
    return (
      <section className="dr-board empty" aria-label="分镜">
        <Clapperboard size={34} />
        <h3>分镜会出现在这里</h3>
        <p>
          在左边写一个想法、传一张图或一段参考视频。编导写好的分镜可以逐镜改提示词、一键生成，再整条导入编辑器。
        </p>
      </section>
    );
  const pending = (no: number) => queue.includes(no) || submitting === no;
  const notStarted = board.shots.filter((s) => {
    const t = taskOf(s.no);
    return !pending(s.no) && (!t || t.status === 'failed' || t.status === 'cancelled');
  });
  return (
    <section className="dr-board" aria-label="分镜">
      <header className="dr-board-head">
        <div>
          <h3>{board.title}</h3>
          {board.logline && <p>{board.logline}</p>}
          <div className="dr-board-meta">
            <span>
              <Clock3 size={12} /> {totalSeconds(board)} 秒
              {cutSeconds(board) !== totalSeconds(board) && (
                <span title="成片按每镜「成片保留」秒数剪，导入编辑器时自动裁切">
                  {' '}
                  · 成片 {cutSeconds(board)} 秒
                </span>
              )}
            </span>
            <span>{board.aspectRatio}</span>
            <span>{board.resolution.toUpperCase()}</span>
            <span>{board.shots.length} 镜</span>
          </div>
          {board.style && <p className="dr-board-style">{board.style}</p>}
        </div>
        {versions.length > 1 && (
          <div className="dr-versions" role="radiogroup" aria-label="分镜版本">
            {versions.map((v, i) => (
              <button
                key={v.id}
                role="radio"
                aria-checked={v.id === message.id}
                className={'chip ' + (v.id === message.id ? 'on' : '')}
                onClick={() => onFocus(v.id)}
              >
                v{i + 1}
              </button>
            ))}
          </div>
        )}
      </header>
      <div className="dr-board-actions">
        <button
          className="primary small"
          disabled={!canGenerate || !notStarted.length || availableQuota <= 0}
          title={
            !canGenerate ? '视频服务未配置或已关闭' : availableQuota <= 0 ? '生成配额为 0' : ''
          }
          onClick={() => setConfirm(notStarted.map((s) => s.no))}
        >
          <Sparkles size={15} /> 生成全部
          {notStarted.length < board.shots.length && notStarted.length
            ? `（剩 ${notStarted.length} 镜）`
            : ''}
        </button>
        <button className="secondary small" onClick={() => void toEditor()}>
          <Film size={15} /> 导入编辑器
        </button>
        <button
          className="secondary small"
          onClick={() =>
            void navigator.clipboard
              .writeText(storyboardText(board))
              .then(() => notify('已复制整份分镜'))
          }
        >
          <Copy size={15} /> 复制
        </button>
      </div>
      {queue.length > 0 && (
        <p className="help-text dr-queue-note">
          <Hourglass size={13} /> 还有 {queue.length} 镜在排队，等前面的任务结束后自动提交。离开 AI
          编导页会暂停排队，回来后可再点「生成全部」。
        </p>
      )}
      <ol className="dr-shots">
        {board.shots.map((s) => {
          const t = taskOf(s.no);
          const result = resultOf(s.no);
          const refs = s.refs.map((n) => refImages[n - 1]).filter(Boolean);
          const state = pending(s.no)
            ? queue.includes(s.no) && submitting !== s.no
              ? 'queued'
              : 'submitting'
            : t?.status;
          return (
            <li key={s.no} className="dr-shot">
              <div className="dr-shot-head">
                <span className="dr-shot-no">{String(s.no).padStart(2, '0')}</span>
                <span className="dr-shot-spec">
                  {[s.shot, s.camera].filter(Boolean).join(' · ')}
                </span>
                <label className="dr-shot-dur" title="单镜时长">
                  <input
                    type="number"
                    aria-label={`镜头 ${s.no} 时长`}
                    min={cap?.durations[0] ?? 4}
                    max={cap?.durations[cap.durations.length - 1] ?? 15}
                    defaultValue={s.duration}
                    key={message.id + s.no + s.duration}
                    onBlur={(e) => {
                      const v = Math.round(Number(e.target.value));
                      if (v && v !== s.duration) void saveShot(s, { duration: v });
                    }}
                  />
                  秒
                </label>
                {s.keep !== undefined && (
                  <span className="dr-shot-keep" title="生成后只取开头这么多秒放进成片，导入编辑器时自动裁切">
                    成片取 {s.keep} 秒
                  </span>
                )}
                <ShotStatus state={state} progress={t?.progress || 0} />
              </div>
              {result ? (
                <video
                  className="dr-shot-video"
                  src={mediaUrl(result.id)}
                  controls
                  preload="metadata"
                />
              ) : (
                s.visual && <p className="dr-shot-visual">{s.visual}</p>
              )}
              {(s.line || s.caption) && (
                <p className="dr-shot-line">
                  {s.line && <span>台词：{s.line}</span>}
                  {s.caption && <span>花字：{s.caption}</span>}
                </p>
              )}
              <textarea
                className="dr-shot-prompt"
                aria-label={`镜头 ${s.no} 提示词`}
                defaultValue={s.prompt}
                key={message.id + s.no + s.prompt.length + s.prompt.slice(0, 8)}
                maxLength={2000}
                onBlur={(e) => {
                  const v = e.target.value.trim();
                  if (v.length >= 5 && v !== s.prompt) void saveShot(s, { prompt: v });
                }}
              />
              {refs.length > 0 && (
                <div className="dr-shot-refs">
                  {refs.map((r, i) => (
                    <img
                      key={r.assetId + i}
                      src={mediaUrl(r.assetId)}
                      alt={r.name}
                      title={`参考图 ${s.refs[i]}`}
                    />
                  ))}
                  <small>按多图参考发送</small>
                </div>
              )}
              {t?.error && <p className="dr-shot-error">{t.error.split('\n')[0]}</p>}
              <div className="dr-shot-actions">
                <button
                  className="text-button"
                  disabled={
                    !canGenerate ||
                    pending(s.no) ||
                    (!!t && ACTIVE.includes(t.status)) ||
                    availableQuota <= 0
                  }
                  onClick={() => setConfirm([s.no])}
                >
                  <Sparkles size={13} /> {t ? '重新生成' : '生成这一镜'}
                </button>
                <button className="text-button" onClick={() => onSeed(s.prompt)}>
                  <Wand2 size={13} /> 去 AI 创作里调
                </button>
                <button
                  className="text-button"
                  onClick={() =>
                    void navigator.clipboard.writeText(s.prompt).then(() => notify('已复制提示词'))
                  }
                >
                  <Copy size={13} /> 复制
                </button>
                {result && (
                  <a className="text-button" href={mediaUrl(result.id) + '?download=1'}>
                    <ArrowUpRight size={13} /> 下载
                  </a>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {confirm && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="确认生成">
          <div className="modal dr-confirm">
            <div className="panel-heading">
              <h2>确认生成 {confirm.length} 镜</h2>
            </div>
            <div className="panel-body">
              <p>
                共{' '}
                {board.shots
                  .filter((s) => confirm.includes(s.no))
                  .reduce((n, s) => n + s.duration, 0)}{' '}
                秒 · {board.aspectRatio} · {board.resolution.toUpperCase()} · {cap?.modelId}
              </p>
              <p>
                每镜预占 1 次生成配额，共 {confirm.length} 次；你现在可用 {availableQuota} 次。
                {confirm.length > availableQuota && (
                  <strong className="warn-text"> 配额不够，只会提交前 {availableQuota} 镜。</strong>
                )}
              </p>
              <p className="help-text">
                真实生成会产生供应商费用。运行中的任务取消后供应商仍可能计费。
              </p>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(e) => setConsent(e.target.checked)}
                />
                <span>
                  我拥有素材使用权，同意将提示词和参考图发送至
                  {health?.provider === 'seedance' ? ' Zomio 网关及火山方舟' : ' fal'}
                  处理，并为每镜预占 1 次生成配额。
                </span>
              </label>
              <div className="dr-editor-actions">
                <button
                  className="secondary"
                  onClick={() => {
                    setConfirm(null);
                    setConsent(false);
                  }}
                >
                  取消
                </button>
                <button
                  className="primary"
                  disabled={!consent}
                  onClick={() => void start(confirm.slice(0, Math.max(0, availableQuota)))}
                >
                  <Sparkles size={15} /> 开始生成
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function ShotStatus({ state, progress }: { state?: string; progress: number }) {
  if (!state) return <span className="dr-shot-state">未生成</span>;
  const map: Record<string, [string, React.ReactNode]> = {
    queued: ['排队中', <Hourglass size={12} key="i" />],
    submitting: ['提交中', <LoaderCircle size={12} className="spin" key="i" />],
    running: [`生成中 ${progress}%`, <LoaderCircle size={12} className="spin" key="i" />],
    cancelling: ['取消中', <LoaderCircle size={12} className="spin" key="i" />],
    succeeded: ['已完成', <CheckCircle2 size={12} key="i" />],
    failed: ['失败', <AlertCircle size={12} key="i" />],
    cancelled: ['已取消', <AlertCircle size={12} key="i" />],
    uncertain: ['核对中', <Hourglass size={12} key="i" />],
  };
  const [label, icon] = map[state] || [state, null];
  return (
    <span className={'dr-shot-state ' + state}>
      {icon}
      {label}
    </span>
  );
}
