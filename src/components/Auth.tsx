'use client';
import { useState } from 'react';
import { ArrowRight, Clapperboard, ShieldCheck, Layers, Film } from 'lucide-react';
import { api } from './client';
export default function Auth({
  setup,
  local,
  onDone,
}: {
  setup: boolean;
  local: boolean;
  onDone: () => void;
}) {
  const [register, setRegister] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const form = new FormData(event.currentTarget);
    try {
      await api('auth/' + (setup ? 'setup' : register ? 'register' : 'login'), {
        method: 'POST',
        body: JSON.stringify(Object.fromEntries(form)),
      });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="auth-page">
      <section className="auth-story">
        <a className="brand" href="/">
          <span className="brand-icon">
            <Clapperboard size={23} />
          </span>
          Zomio<span className="brand-tag">视频工作台</span>
        </a>
        <div className="auth-pitch">
          <span className="eyebrow">A LITTLE IDEA. A BIGGER STORY.</span>
          <h1>
            让想象
            <br />
            有声，有色，
            <br />
            <em>有故事。</em>
          </h1>
          <p>用一句话生成镜头，在多轨时间线上剪成片，导出 MP4。</p>
          <div className="auth-art">
            <div className="art-sun" />
            <div className="art-hill hill-one" />
            <div className="art-hill hill-two" />
            <span>
              <Film size={18} /> 16:9 · 1080P
            </span>
          </div>
          <div className="auth-features">
            <span>
              <ShieldCheck size={17} /> 私有素材空间
            </span>
            <span>
              <Layers size={17} /> 多轨创作
            </span>
          </div>
        </div>
        <small>素材和密钥只保存在你自己的服务器上。</small>
      </section>
      <section className="auth-form-area">
        <div className="auth-form">
          <span className="eyebrow">WELCOME TO YOUR STUDIO</span>
          <h2>{setup ? '创建你的创作空间' : register ? '加入创作空间' : '欢迎回来'}</h2>
          <p className="muted">
            {setup
              ? '首次启动，请设置管理员账号。'
              : register
                ? '使用管理员发放的邀请码加入。'
                : '登录后继续你的故事。'}
          </p>
          {setup && !local ? (
            <div className="notice warning">正式环境请先运行 npm run setup 初始化管理员。</div>
          ) : (
            <form onSubmit={submit}>
              {(setup || register) && (
                <label>
                  你的称呼
                  <input name="name" placeholder="怎么称呼你" required maxLength={40} />
                </label>
              )}
              <label>
                邮箱
                <input
                  name="email"
                  type="email"
                  autoComplete="username"
                  placeholder="you@example.com"
                  required
                />
              </label>
              <label>
                密码
                <input
                  name="password"
                  type="password"
                  autoComplete={setup || register ? 'new-password' : 'current-password'}
                  minLength={setup || register ? 12 : 1}
                  maxLength={128}
                  placeholder={setup || register ? '至少 12 位，建议使用随机密码' : '输入你的密码'}
                  required
                />
              </label>
              {register && !setup && (
                <label>
                  邀请码
                  <input name="invite" placeholder="粘贴管理员发给你的邀请码" required />
                </label>
              )}
              {error && (
                <p role="alert" className="error-box">
                  {error}
                </p>
              )}
              <button className="primary wide" disabled={busy}>
                {busy ? '正在处理…' : setup ? '创建管理员' : register ? '创建账号' : '进入工作台'}
                <ArrowRight size={17} />
              </button>
            </form>
          )}
          {!setup && (
            <button
              className="text-button auth-switch"
              onClick={() => {
                setRegister(!register);
                setError('');
              }}
            >
              {register ? '已有账号？返回登录' : '有邀请码？创建账号'}
            </button>
          )}
          <div className="auth-note">
            <ShieldCheck size={17} />
            <span>平台凭据仅保存在服务端。请勿在提示词或素材中放入密钥。</span>
          </div>
        </div>
      </section>
    </main>
  );
}
