'use client';
import { useEffect, useRef, useState } from 'react';
import { KeyRound, X, ShieldCheck, LoaderCircle } from 'lucide-react';
import type { VideoServiceSettings, VideoService, SeedanceVersion } from '@/shared/types';
import { api } from './client';
import {
  videoCapabilitiesFor,
  videoVendorLabel,
  videoVendorOf,
  looksLikeModelId,
} from '@/shared/capabilities';
export default function VideoServiceDialog({
  onClose,
  onSaved,
  onAdmin,
}: {
  onClose: () => void;
  onSaved: () => Promise<void>;
  onAdmin: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [settings, setSettings] = useState<VideoServiceSettings | null>(null);
  const [provider, setProvider] = useState<VideoService>('seedance');
  const [modelId, setModelId] = useState('');
  const [version, setVersion] = useState<SeedanceVersion>('2.0');
  // Every model the admin has seen: saved list, previously hidden ones and freshly probed ones.
  const [models, setModels] = useState<string[]>([]);
  // Ticked = offered in the create-page dropdown. Unticked = hidden (a refresh won't re-add it).
  const [checked, setChecked] = useState<string[]>([]);
  const [fresh, setFresh] = useState<string[]>([]);
  const [manual, setManual] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [password, setPassword] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [confirmPaid, setConfirmPaid] = useState(false);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const stored = settings?.provider === provider && settings.configured;
  useEffect(() => {
    // Ignore a stale response (React dev double-invokes effects) so it cannot reset
    // choices the admin already made in the form.
    let current = true;
    if (!dialog.current?.open) dialog.current?.showModal();
    void api<VideoServiceSettings>('admin/video-service')
      .then((s) => {
        if (!current) return;
        setSettings(s);
        setProvider(s.provider);
        setModelId(s.modelId);
        const saved = [...new Set([s.modelId, ...(s.models || [])].filter(Boolean))];
        setModels([...saved, ...(s.hiddenModels || []).filter((m) => !saved.includes(m))]);
        setChecked(saved);
        setVersion(s.seedanceVersion);
        setEnabled(s.enabled);
        setRemember(!!s.remembered);
      })
      .catch((e) => current && setError(e.message));
    return () => {
      current = false;
    };
  }, []);
  function close() {
    if (busy) return;
    setApiKey('');
    setPassword('');
    dialog.current?.close();
    onClose();
  }
  function chooseModel(id: string) {
    setModelId(id);
    if (/seedance[-_]?2[-_.]?5/i.test(id)) setVersion('2.5');
    else if (/seedance[-_]?2/i.test(id)) setVersion('2.0');
    else if (/seedance[-_]?1[-_.]?0/i.test(id)) setVersion('1.0');
    // The default is always selectable.
    setChecked((c) => (id && !c.includes(id) ? [...c, id] : c));
  }
  function toggle(id: string, on: boolean) {
    setChecked((c) => (on ? [...c, id] : c.filter((m) => m !== id)));
    // Unticking the default hands "default" to the next ticked model.
    if (!on && id === modelId) {
      const next = checked.find((m) => m !== id);
      setModelId(next || '');
      if (next) chooseModel(next);
    }
  }
  function addManual() {
    const id = manual.trim();
    if (!id) return;
    if (!looksLikeModelId(id)) {
      setError('这里填模型 ID（例如 doubao-seedance-2-5-260628），不是 API 地址。');
      return;
    }
    setError('');
    setModels((l) => (l.includes(id) ? l : [...l, id]));
    setChecked((c) => (c.includes(id) ? c : [...c, id]));
    if (!modelId) chooseModel(id);
    setManual('');
  }
  async function probe() {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const r = await api<{ models: string[]; message: string }>('admin/video-service/models', {
        method: 'POST',
        body: JSON.stringify({
          provider: 'seedance',
          password,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        }),
      });
      // Merge, never replace: models already in the list keep their tick; new ones arrive ticked
      // so one probe makes every account model selectable on the create page.
      const added = r.models.filter((m) => !models.includes(m));
      setModels((l) => [...l, ...added]);
      setChecked((c) => [...c, ...added.filter((m) => !c.includes(m))]);
      setFresh(added);
      setMessage(
        r.message +
          (added.length
            ? ` 新增 ${added.length} 个模型并已勾选；不想在创作页看到的取消勾选即可。`
            : ' 没有新模型。'),
      );
      // Pick a default when none (or an API address) is set. Prefer the newest full model.
      if (r.models.length && !looksLikeModelId(modelId)) {
        const best =
          r.models.find((m) => /2[-_.]5/.test(m) && !/fast|mini/i.test(m)) ||
          r.models.find((m) => !/fast|mini/i.test(m)) ||
          r.models[0];
        chooseModel(best);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function save(clear = false) {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const r = await api<VideoServiceSettings>('admin/video-service', {
        method: 'PATCH',
        body: JSON.stringify({
          provider,
          password,
          enabled: clear ? false : enabled,
          confirmPaid: clear ? false : confirmPaid,
          remember: clear ? false : remember,
          clear,
          ...(provider === 'seedance'
            ? {
                modelId: modelId.trim(),
                seedanceVersion: version,
                models: models.filter((m) => checked.includes(m)),
                hiddenModels: models.filter((m) => !checked.includes(m)),
              }
            : {}),
          ...(!clear && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        }),
      });
      setApiKey('');
      setPassword('');
      setConfirmPaid(false);
      setSettings(r);
      setEnabled(r.enabled);
      setFresh([]);
      const n = provider === 'seedance' ? (r.models || []).length : 0;
      setMessage(
        clear
          ? '已清除所选服务的本机密钥并关闭生成。'
          : (n ? `已保存 ${n} 个模型，创作页的「视频模型」下拉里可以直接切换。` : '') +
              (remember
                ? '配置已保存，重启服务后自动恢复。未提交生成、未消耗配额。'
                : '配置已保存到服务内存（密钥重启后需重新填写，模型清单会保留）。未提交生成、未消耗配额。'),
      );
      await onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="service-dialog"
      aria-labelledby="video-service-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="panel-heading">
        <h2 id="video-service-title">
          <KeyRound size={19} />
          配置视频服务
        </h2>
        <button
          type="button"
          className="icon-button"
          aria-label="关闭视频服务配置"
          disabled={busy}
          onClick={close}
        >
          <X size={20} />
        </button>
      </div>
      <div className="service-dialog-body">
        <p className="service-intro">
          选择视频服务，填写密钥与管理员密码。读取模型只验证认证，保存配置不会生成视频。
        </p>
        <div className="notice">
          <ShieldCheck size={18} />
          <span>
            火山 Seedance 通过你的 Zomio 网关转发。网关密钥只发送到 Zomio；fal 使用独立凭据。
            <small>聊天中的旧密钥请先轮换，再在本弹窗填写新密钥。</small>
          </span>
        </div>
        {settings && (
          <>
            <div className="service-status" aria-live="polite">
              <span>当前服务：{settings.provider === 'seedance' ? '火山 Seedance' : 'fal.ai'}</span>
              <span>凭据：{settings.configured ? '已配置（不回显）' : '未配置'}</span>
              <span>生成开关：{settings.enabled ? '已开启' : '已关闭'}</span>
              <span>
                保存方式：
                {settings.source === 'saved'
                  ? '本机文件'
                  : settings.source === 'environment'
                    ? '环境变量'
                    : settings.source === 'memory'
                      ? '仅内存'
                      : '—'}
              </span>
              {settings.paused && <span>管理员暂停中，需到后台解除</span>}
            </div>
            {!settings.editable ? (
              <p className="notice">
                正式部署请在服务端配置
                VIDEO_PROVIDER、ZOMIO_API_KEY、ZOMIO_SEEDANCE_MODEL、SEEDANCE_VERSION 和
                ENABLE_PAID_GENERATION；fal 使用 FAL_KEY。重启 Web 与 Worker 后生效。
              </p>
            ) : (
              <form
                autoComplete="off"
                onSubmit={(e) => {
                  e.preventDefault();
                  void save();
                }}
              >
                <label className="service-field">
                  视频服务
                  <select
                    aria-label="视频服务"
                    value={provider}
                    disabled={busy}
                    onChange={(e) => {
                      const next = e.target.value as VideoService;
                      setProvider(next);
                      setApiKey('');
                      setMessage('');
                      setError('');
                      setConfirmPaid(false);
                      setEnabled(next === settings.provider ? settings.enabled : false);
                    }}
                  >
                    <option value="seedance">火山 Seedance（Zomio 网关）</option>
                    <option value="fal">fal.ai（独立密钥）</option>
                  </select>
                </label>
                {provider === 'seedance' && (
                  <p className="service-help">
                    视频地址：https://zhili.zomio.cn/api/v3/contents/generations/tasks
                    <br />
                    当前开放文生视频、图生视频。参考视频需要公网 HTTPS 地址，本机通道暂不开放。
                  </p>
                )}
                <label className="service-field">
                  {provider === 'seedance' ? 'Zomio 网关 API Key' : 'fal.ai API Key'}
                  <input
                    type="password"
                    name="video-service-secret"
                    aria-label={provider === 'seedance' ? 'Zomio 网关 API Key' : 'fal.ai API Key'}
                    autoComplete="new-password"
                    spellCheck={false}
                    autoCapitalize="none"
                    maxLength={4096}
                    value={apiKey}
                    disabled={busy}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      setMessage('');
                    }}
                    placeholder={stored ? '留空保留现有密钥；填写则替换' : '填写所选服务的新密钥'}
                  />
                </label>
                <p className="service-help">
                  密钥只保存在本机服务进程内存，不写入文件、浏览器存储或日志；服务重启后需重新填写。关闭弹窗会清空输入框。
                </p>
                <label className="service-field">
                  当前管理员密码
                  <input
                    type="password"
                    name="video-service-admin-password"
                    aria-label="当前管理员密码"
                    autoComplete="current-password"
                    maxLength={128}
                    required
                    value={password}
                    disabled={busy}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="敏感配置需再次验证管理员身份"
                  />
                </label>
                {provider === 'seedance' && (
                  <>
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy || !password || (!apiKey.trim() && !stored)}
                      onClick={() => void probe()}
                    >
                      验证密钥并读取模型（不生成）
                    </button>
                    <div className="service-field" role="group" aria-label="可选视频模型">
                      <span>
                        可选视频模型{' '}
                        <small className="muted">
                          （已勾选 {checked.length} 个 · 勾选的会出现在创作页下拉里，单选「默认」是没选时用的那个）
                        </small>
                      </span>
                      {models.length ? (
                        <div className="model-list">
                          {models.map((m) => (
                            <div
                              key={m}
                              className={'model-row' + (fresh.includes(m) ? ' is-new' : '')}
                            >
                              <input
                                type="checkbox"
                                aria-label={`在创作页提供 ${m}`}
                                checked={checked.includes(m)}
                                disabled={busy}
                                onChange={(e) => toggle(m, e.target.checked)}
                              />
                              <span className="model-name" title={m}>
                                {m}
                                <small>{videoVendorLabel(m)}</small>
                              </span>
                              <label className="model-default">
                                <input
                                  type="radio"
                                  name="default-video-model"
                                  aria-label={`设 ${m} 为默认`}
                                  checked={modelId === m}
                                  disabled={busy}
                                  onChange={() => chooseModel(m)}
                                />
                                默认
                              </label>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="service-help">
                          还没有模型。点上方「验证密钥并读取模型」，账号可用的模型会一次全部列出并勾选。
                        </p>
                      )}
                      <div className="model-add">
                        <input
                          aria-label="手动添加模型 ID"
                          value={manual}
                          maxLength={160}
                          disabled={busy}
                          onChange={(e) => setManual(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              addManual();
                            }
                          }}
                          placeholder="列表里没有？填网关后台给出的准确模型 ID"
                        />
                        <button
                          type="button"
                          className="secondary small"
                          disabled={busy || !manual.trim()}
                          onClick={addManual}
                        >
                          添加
                        </button>
                      </div>
                    </div>
                    <label className="service-field">
                      模型版本
                      <select
                        aria-label="模型版本"
                        value={version}
                        disabled={busy}
                        onChange={(e) => {
                          setVersion(e.target.value as SeedanceVersion);
                          setConfirmPaid(false);
                        }}
                      >
                        <option value="1.0">Seedance 1.0</option>
                        <option value="2.0">Seedance 2.0</option>
                        <option value="2.5">Seedance 2.5</option>
                      </select>
                    </label>
                    {!!modelId.trim() && !looksLikeModelId(modelId) && (
                      <p className="service-error" role="alert">
                        这里填的是 API 地址，不是模型 ID。点上方「验证密钥并读取模型」会自动选好模型。
                      </p>
                    )}
                    {(() => {
                      const id = modelId.trim();
                      if (!id) return null;
                      const vendor = videoVendorOf(id);
                      const cap = videoCapabilitiesFor(id, version)[0];
                      if (!cap) return null;
                      if (vendor !== 'ark')
                        return (
                          <p className="service-help">
                            按模型 ID 识别为{videoVendorLabel(id)}模型（gateway vendor={vendor}）：时长{' '}
                            {cap.durations[0]}–{cap.durations[cap.durations.length - 1]} 秒，分辨率{' '}
                            {cap.resolutions.join(' / ')}。该厂商的时长与比例上限尚未在网关上逐项验证，
                            超出范围会由网关拒绝并给出原因，不会悄悄扣费。
                          </p>
                        );
                      return (
                        <p className="service-help">
                          按模型 ID 识别为 Seedance {cap.version}：时长 {cap.durations[0]}–
                          {cap.durations[cap.durations.length - 1]} 秒，分辨率{' '}
                          {cap.resolutions.join(' / ')}
                          {cap.version === '2.5' ? '；图生视频自动使用参考图比例' : ''}。
                          {cap.version !== version && ' 已以模型 ID 为准，忽略上面的版本选择。'}
                        </p>
                      );
                    })()}
                  </>
                )}
                <label className="service-check">
                  <input
                    type="checkbox"
                    checked={enabled}
                    disabled={busy}
                    onChange={(e) => {
                      setEnabled(e.target.checked);
                      setConfirmPaid(false);
                    }}
                  />
                  允许用户提交真实付费生成
                </label>
                {enabled && (
                  <label className="service-check service-cost">
                    <input
                      type="checkbox"
                      checked={confirmPaid}
                      disabled={busy}
                      onChange={(e) => setConfirmPaid(e.target.checked)}
                    />
                    我确认使用自己的{provider === 'seedance' ? ' Zomio 网关' : ' fal'}
                    账户及预算；用户点击生成后可能产生供应商费用，取消不保证免计费。
                  </label>
                )}
                <label className="service-check">
                  <input
                    type="checkbox"
                    checked={remember}
                    disabled={busy}
                    onChange={(e) => setRemember(e.target.checked)}
                  />
                  在本机记住配置（保存到项目 data 目录，已被 git 忽略；重启无需重填）
                </label>
                <div className="service-actions">
                  <button
                    className="primary"
                    type="submit"
                    disabled={
                      busy ||
                      !password ||
                      (provider === 'seedance' && !!modelId.trim() && !looksLikeModelId(modelId)) ||
                      (enabled && (!confirmPaid || (provider === 'seedance' && !modelId.trim())))
                    }
                  >
                    {busy ? <LoaderCircle size={16} className="spin" /> : <KeyRound size={16} />}
                    保存配置（不生成）
                  </button>
                  <button
                    type="button"
                    className="text-button danger"
                    disabled={busy || !password || !stored}
                    onClick={() => void save(true)}
                  >
                    清除密钥并关闭生成
                  </button>
                </div>
              </form>
            )}
          </>
        )}
        {!settings && !error && <p>正在读取配置状态…</p>}
        {error && (
          <p className="service-error" role="alert">
            {error}
          </p>
        )}
        {message && (
          <p className="service-success" role="status">
            {message}
          </p>
        )}
        <div className="service-next">
          <strong>配置后仍不能生成？按顺序检查</strong>
          <p>
            ① 勾选「允许用户提交真实付费生成」并确认预算；② 管理后台给账号分配配额、确认未暂停；③ 创作页写至少 5 个字的提示词、勾选素材授权后点生成。
          </p>
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={() => {
              close();
              onAdmin();
            }}
          >
            打开管理后台，分配配额 →
          </button>
        </div>
      </div>
    </dialog>
  );
}
