'use client';
import { useState, useEffect } from 'react';
import {
  Users,
  ShieldCheck,
  Sparkles,
  HardDrive,
  Plus,
  Copy,
  RefreshCw,
  Pause,
  Play,
} from 'lucide-react';
import type { User, VideoTask } from '@/shared/types';
import { api, size } from './client';
import DirectorAdmin from './DirectorAdmin';
interface Overview {
  users: User[];
  tasks: (VideoTask & { email: string })[];
  usage: { user_id: string; bytes: string }[];
  audit: { id: string; action: string; created_at: string; detail: Record<string, unknown> }[];
  freeBytes: number;
  generationPaused: boolean;
}
export default function Admin({
  currentUser,
  notify,
}: {
  currentUser: User;
  notify: (s: string) => void;
}) {
  const [data, setData] = useState<Overview | null>(null);
  const [invite, setInvite] = useState('');
  const [email, setEmail] = useState('');
  const [deltas, setDeltas] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  async function load() {
    try {
      setData(await api<Overview>('admin/overview'));
    } catch (e) {
      notify((e as Error).message);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  async function action(fn: () => Promise<unknown>, message: string) {
    setBusy(true);
    try {
      await fn();
      notify(message);
      await load();
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function createInvite() {
    await action(async () => {
      const r = await api<{ invite: string }>('admin/invitations', {
        method: 'POST',
        body: JSON.stringify({ email: email || undefined, days: 7 }),
      });
      setInvite(r.invite);
    }, '已创建一次性邀请，有效期 7 天');
  }
  async function resolve(id: string) {
    const note = prompt(
      '请先在供应商后台核对任务。确认没有有效结果后，填写至少 10 个字的核对说明。此操作释放本站配额，不代表供应商退款。',
    );
    if (!note) return;
    await action(
      () =>
        api('admin/tasks/' + id + '/resolve', {
          method: 'POST',
          body: JSON.stringify({ outcome: 'failed', note }),
        }),
      '已记录人工核对并释放本站配额',
    );
  }
  return (
    <section className="page-section admin-page">
      <div className="page-heading">
        <div>
          <span className="eyebrow">SPACE ADMINISTRATION</span>
          <h1>
            让创作空间，有序运转
            <span className="heading-dot" aria-hidden="true" />
          </h1>
          <p>邀请、配额与运行状态。这里不会显示或回读任何服务端密钥。</p>
        </div>
        <button className="secondary" onClick={() => void load()}>
          <RefreshCw size={16} />
          刷新
        </button>
      </div>
      {data ? (
        <>
          <div className="stats-grid">
            <div className="stat-card">
              <Users size={21} />
              <span>空间成员</span>
              <strong>
                {data.users.length}
                <small>人</small>
              </strong>
            </div>
            <div className="stat-card">
              <Sparkles size={21} />
              <span>未完成任务</span>
              <strong>
                {
                  data.tasks.filter((t) => !['succeeded', 'failed', 'cancelled'].includes(t.status))
                    .length
                }
                <small>个</small>
              </strong>
            </div>
            <div className="stat-card">
              <HardDrive size={21} />
              <span>素材存储</span>
              <strong>{size(data.usage.reduce((n, u) => n + Number(u.bytes), 0))}</strong>
            </div>
            <div className="stat-card">
              <ShieldCheck size={21} />
              <span>服务器剩余空间</span>
              <strong>{size(data.freeBytes)}</strong>
            </div>
          </div>
          <div className="admin-control-grid">
            <section className="panel">
              <div className="panel-heading">
                <h2>邀请新成员</h2>
                <span className="mini-tag">仅限受邀</span>
              </div>
              <div className="panel-body">
                <p className="muted">每个邀请码仅可使用一次。新成员默认没有生成额度。</p>
                <label>
                  限定邮箱（可选）
                  <input
                    aria-label="邀请限定邮箱"
                    type="email"
                    placeholder="不填写则不限邮箱"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </label>
                <button className="primary" disabled={busy} onClick={() => void createInvite()}>
                  <Plus size={16} />
                  创建 7 天邀请
                </button>
                {invite && (
                  <div className="invite-code">
                    <code>{invite}</code>
                    <button
                      className="icon-button"
                      aria-label="复制邀请码"
                      onClick={() =>
                        void navigator.clipboard
                          .writeText(invite)
                          .then(() => notify('邀请码已复制'))
                      }
                    >
                      <Copy size={16} />
                    </button>
                  </div>
                )}
              </div>
            </section>
            <section className="panel">
              <div className="panel-heading">
                <h2>运行控制</h2>
              </div>
              <div className="panel-body">
                <div className="notice">
                  <ShieldCheck size={17} />
                  <span>
                    真实生成须配置独立凭据，并在环境变量显式开启。此开关不能绕过服务端付费总开关。
                  </span>
                </div>
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    void action(
                      () =>
                        api('admin/generation', {
                          method: 'PATCH',
                          body: JSON.stringify({ paused: !data.generationPaused }),
                        }),
                      data.generationPaused ? '已恢复接收生成请求' : '已暂停接收新生成请求',
                    )
                  }
                >
                  {data.generationPaused ? <Play size={16} /> : <Pause size={16} />}{' '}
                  {data.generationPaused ? '恢复新生成任务' : '暂停新生成任务'}
                </button>
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() =>
                    void action(
                      () => api('admin/maintenance', { method: 'POST' }),
                      '已清理过期会话、登录记录和 90 天前的审计记录',
                    )
                  }
                >
                  清理过期运行记录
                </button>
              </div>
            </section>
            <DirectorAdmin notify={notify} />
          </div>
          <section className="panel admin-table-panel">
            <div className="panel-heading">
              <h2>成员与配额</h2>
              <small>配额不是供应商计价单位；运行中预占不可直接扣除</small>
            </div>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>成员</th>
                    <th>身份</th>
                    <th>剩余 / 预占</th>
                    <th>存储用量</th>
                    <th>调整配额</th>
                    <th>账号状态</th>
                  </tr>
                </thead>
                <tbody>
                  {data.users.map((u) => (
                    <tr key={u.id}>
                      <td>
                        <strong>{u.name}</strong>
                        <small>{u.email}</small>
                      </td>
                      <td>{u.role === 'admin' ? '管理员' : '创作者'}</td>
                      <td>
                        {u.quota} / {u.reserved}
                      </td>
                      <td>
                        {size(Number(data.usage.find((s) => s.user_id === u.id)?.bytes || 0))} /{' '}
                        {size(u.storage_limit)}
                        <button
                          className="text-button"
                          onClick={() => {
                            const n = prompt(
                              '设置该用户素材空间上限（GB，1–1000）',
                              String(Math.round(u.storage_limit / 1024 ** 3)),
                            );
                            if (n !== null)
                              void action(
                                () =>
                                  api('admin/users/' + u.id, {
                                    method: 'PATCH',
                                    body: JSON.stringify({ storageLimitGB: Number(n) }),
                                  }),
                                '已调整存储上限',
                              );
                          }}
                        >
                          调整
                        </button>
                      </td>
                      <td>
                        <div className="quota-adjust">
                          <input
                            aria-label={'调整 ' + u.email + ' 配额'}
                            type="number"
                            placeholder="± 次数"
                            value={deltas[u.id] || ''}
                            onChange={(e) => setDeltas({ ...deltas, [u.id]: e.target.value })}
                          />
                          <button
                            className="secondary small"
                            disabled={busy || !deltas[u.id]}
                            onClick={() =>
                              void action(async () => {
                                await api('admin/users/' + u.id, {
                                  method: 'PATCH',
                                  body: JSON.stringify({ quotaDelta: Number(deltas[u.id]) }),
                                });
                                setDeltas((old) => ({ ...old, [u.id]: '' }));
                              }, '已调整配额')
                            }
                          >
                            应用
                          </button>
                        </div>
                      </td>
                      <td>
                        <button
                          className={'text-button ' + (u.disabled ? 'danger' : '')}
                          disabled={busy || u.id === currentUser.id}
                          onClick={() =>
                            void action(
                              () =>
                                api('admin/users/' + u.id, {
                                  method: 'PATCH',
                                  body: JSON.stringify({ disabled: !u.disabled }),
                                }),
                              '账号状态已更新',
                            )
                          }
                        >
                          {u.disabled ? '已停用 · 启用' : '正常 · 停用'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <section className="panel">
            <div className="panel-heading">
              <h2>需要核对的任务</h2>
              <small>提交不确定时，系统不会重新提交或自动释放预占</small>
            </div>
            <div className="panel-body">
              {data.tasks
                .filter((t) => t.status === 'uncertain')
                .map((t) => (
                  <div className="task-row" key={t.id}>
                    <div className="task-detail">
                      <strong>{t.email}</strong>
                      <small>{t.id}</small>
                      <p>{t.error}</p>
                    </div>
                    <button className="secondary small" onClick={() => void resolve(t.id)}>
                      核对后释放配额
                    </button>
                  </div>
                ))}
              {!data.tasks.some((t) => t.status === 'uncertain') && (
                <p className="muted">没有待核对任务。</p>
              )}
            </div>
          </section>
          <section className="panel">
            <div className="panel-heading">
              <h2>审计记录</h2>
              <small>最近 100 条 · 不保存提示词或凭据</small>
            </div>
            <div className="audit-list">
              {data.audit.slice(0, 30).map((a) => (
                <div key={a.id}>
                  <span>{a.action}</span>
                  <small>{new Date(a.created_at).toLocaleString('zh-CN')}</small>
                </div>
              ))}
            </div>
          </section>
        </>
      ) : (
        <p className="muted">正在读取运行状态…</p>
      )}
    </section>
  );
}
