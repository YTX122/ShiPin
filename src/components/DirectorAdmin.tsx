'use client';
import { useState, useEffect } from 'react';
import { Pause, Play, ScrollText } from 'lucide-react';
import type { ChatModelInfo } from '@/shared/director';
import { api } from './client';

interface State {
  paused: boolean;
  disabled: string[];
  limits: { perMinute: number; perDay: number };
  usage: { model: string; calls: number; tokens: number }[];
}
export default function DirectorAdmin({ notify }: { notify: (s: string) => void }) {
  const [s, setS] = useState<State | null>(null);
  const [models, setModels] = useState<ChatModelInfo[]>([]);
  const [busy, setBusy] = useState(false);
  async function load() {
    try {
      setS(await api<State>('director/admin'));
      setModels((await api<{ models: ChatModelInfo[] }>('director/models?refresh=1')).models);
    } catch (e) {
      notify((e as Error).message);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  async function save(patch: Partial<Pick<State, 'paused' | 'disabled'>>, message: string) {
    setBusy(true);
    try {
      await api('director/admin', { method: 'PATCH', body: JSON.stringify(patch) });
      notify(message);
      await load();
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!s) return null;
  const off = new Set(s.disabled);
  return (
    <section className="panel dr-admin">
      <div className="panel-heading">
        <h2>
          <ScrollText size={17} /> AI 编导
        </h2>
        <span className="mini-tag">不扣生成配额</span>
      </div>
      <div className="panel-body">
        <p className="muted">
          文本对话走 Zomio 网关的文本模型，按次限流：每人每分钟 {s.limits.perMinute} 次、每天{' '}
          {s.limits.perDay} 次（环境变量 DIRECTOR_PER_MINUTE /
          DIRECTOR_PER_DAY）。只有在分镜里点「生成」才会预占视频生成配额。
        </p>
        <button
          className="secondary"
          disabled={busy}
          onClick={() =>
            void save({ paused: !s.paused }, s.paused ? '已恢复 AI 编导' : '已暂停 AI 编导')
          }
        >
          {s.paused ? <Play size={16} /> : <Pause size={16} />}{' '}
          {s.paused ? '恢复 AI 编导' : '暂停 AI 编导'}
        </button>
        <div className="field-header">
          <label className="field-title">可用模型</label>
          <span>取消勾选即停用，所有成员都不能再选它</span>
        </div>
        <div className="dr-admin-models">
          {models.map((m) => (
            <label key={m.id} className="checkbox-label">
              <input
                type="checkbox"
                checked={!off.has(m.id)}
                disabled={busy}
                onChange={(e) => {
                  const next = new Set(off);
                  if (e.target.checked) next.delete(m.id);
                  else next.add(m.id);
                  void save(
                    { disabled: [...next] },
                    e.target.checked ? `已启用 ${m.id}` : `已停用 ${m.id}`,
                  );
                }}
              />
              <span>
                {m.id}
                {m.pinned && <em className="mini-tag">常用</em>}
              </span>
            </label>
          ))}
          {!models.length && <p className="muted">读不到网关模型列表，先配置 Zomio 网关密钥。</p>}
        </div>
        <div className="field-header">
          <label className="field-title">近 24 小时用量</label>
        </div>
        {s.usage.length ? (
          <table className="dr-admin-usage">
            <thead>
              <tr>
                <th>模型</th>
                <th>次数</th>
                <th>tokens</th>
              </tr>
            </thead>
            <tbody>
              {s.usage.map((u) => (
                <tr key={u.model}>
                  <td>{u.model}</td>
                  <td>{u.calls}</td>
                  <td>{u.tokens.toLocaleString('zh-CN')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="muted">还没有调用。</p>
        )}
      </div>
    </section>
  );
}
