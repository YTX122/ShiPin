'use client';
import { useState, useEffect, useRef, useCallback } from 'react';
import {
  Clapperboard,
  Sparkles,
  FolderOpen,
  Film,
  SlidersHorizontal,
  Plus,
  LogOut,
  ArrowUpRight,
  ChevronRight,
  PanelLeftClose,
  PanelLeftOpen,
  ShieldCheck,
  LoaderCircle,
  ScrollText,
} from 'lucide-react';
import type { User, Asset, ProjectRecord, VideoTask, ProviderHealth } from '@/shared/types';
import { emptyTimeline } from '@/shared/timeline';
import { api, size } from './client';
import Auth from './Auth';
import Generate from './Generate';
import Library from './Library';
import Editor from './Editor';
import Admin from './Admin';
import VideoServiceDialog from './VideoServiceDialog';
import Director from './Director';
import type { DirectorConversation } from '@/shared/director';
type Tab = 'create' | 'director' | 'assets' | 'editor' | 'works' | 'admin';
export default function Studio() {
  const [ready, setReady] = useState(false);
  const [setup, setSetup] = useState(false);
  const [local, setLocal] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [tab, setTab] = useState<Tab>('create');
  const [assets, setAssets] = useState<Asset[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [tasks, setTasks] = useState<VideoTask[]>([]);
  const [health, setHealth] = useState<ProviderHealth | null>(null);
  const [storage, setStorage] = useState(0);
  const [notice, setNotice] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [videoSettingsOpen, setVideoSettingsOpen] = useState(false);
  // AI 编导 stays mounted after the first visit so drafts and running replies survive tab switches.
  const [directorSeen, setDirectorSeen] = useState(false);
  const [directorOpen, setDirectorOpen] = useState<{ id: string | null; nonce: number } | null>(
    null,
  );
  const [conversations, setConversations] = useState<DirectorConversation[]>([]);
  const [seed, setSeed] = useState<{ prompt: string; nonce: number } | null>(null);
  // A reload used to drop the user back on 「AI 创作」 and unmount the 编导 page, which read as
  // "the conversation was lost". Remember the page and mount 编导 again on load.
  const tabSlot = 'zomio-tab';
  useEffect(() => {
    try {
      const saved = localStorage.getItem(tabSlot) as Tab | null;
      if (saved && ['create', 'director', 'assets', 'editor', 'works', 'admin'].includes(saved)) {
        setTab(saved);
        if (saved === 'director') setDirectorSeen(true);
      }
    } catch {}
  }, []);
  useEffect(() => {
    try {
      localStorage.setItem(tabSlot, tab);
    } catch {}
  }, [tab]);
  const saveRef = useRef<(() => Promise<void>) | null>(null);
  const refresh = useCallback(async (initial = false) => {
    try {
      const me = await api<{ user: User; storageUsed: number }>('auth/me');
      setUser(me.user);
      setStorage(me.storageUsed);
      const [a, t, h] = await Promise.all([
        api<{ assets: Asset[] }>('assets'),
        api<{ tasks: VideoTask[] }>('tasks'),
        api<ProviderHealth>('providers'),
      ]);
      setAssets(a.assets);
      setTasks(t.tasks);
      setHealth(h);
      if (initial) {
        const p = await api<{ projects: ProjectRecord[] }>('projects');
        setProjects(p.projects);
        setSelected(p.projects[0]?.id || null);
      }
    } catch (e) {
      if (initial) setUser(null);
      else setNotice((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void (async () => {
      try {
        const s = await api<{ needsSetup: boolean; local: boolean }>('auth/status');
        setSetup(s.needsSetup);
        setLocal(s.local);
        if (!s.needsSetup) await refresh(true);
      } catch (e) {
        setNotice((e as Error).message);
      } finally {
        setReady(true);
      }
    })();
  }, [refresh]);
  useEffect(() => {
    if (!user) return;
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [user?.id, refresh]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  async function createProject() {
    try {
      await saveRef.current?.();
      const p = emptyTimeline();
      p.name = '未命名作品 ' + (projects.length + 1);
      const result = await api<{ project: ProjectRecord }>('projects', {
        method: 'POST',
        body: JSON.stringify({ timeline: p }),
      });
      setProjects((old) => [result.project, ...old]);
      setSelected(result.project.id);
      setTab('editor');
    } catch (e) {
      setNotice((e as Error).message);
    }
  }
  async function chooseProject(pid: string) {
    try {
      await saveRef.current?.();
      setSelected(pid);
      setTab('editor');
    } catch (e) {
      setNotice('切换前保存失败：' + (e as Error).message);
    }
  }
  function saved(p: ProjectRecord) {
    setProjects((list) => list.map((old) => (old.id === p.id ? p : old)));
  }
  // Returns the assets that were uploaded successfully, in selection order.
  async function onUpload(files: FileList | File[]) {
    const added: Asset[] = [];
    const failed: string[] = [];
    for (const file of Array.from(files)) {
      try {
        // Stream the raw file: large videos never get buffered in memory on either side.
        const r = await api<{ asset: Asset }>('assets/raw', {
          method: 'POST',
          body: file,
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-File-Name': encodeURIComponent(file.name),
          },
        });
        added.push(r.asset);
      } catch (e) {
        failed.push(file.name + '：' + (e as Error).message);
      }
    }
    setNotice(
      failed.length
        ? `已上传 ${added.length} 个，失败 ${failed.length} 个。${failed.join('；')}`
        : added.length === 1
          ? '已上传：' + added[0].name
          : `已上传 ${added.length} 个文件`,
    );
    await refresh();
    return added;
  }
  async function deleteAsset(a: Asset) {
    if (!confirm('删除素材“' + a.name + '”？此操作不可撤销。')) return;
    try {
      await api('assets/' + a.id, { method: 'DELETE' });
      await refresh();
    } catch (e) {
      setNotice((e as Error).message);
    }
  }
  async function logout() {
    try {
      await saveRef.current?.();
      await api('auth/logout', { method: 'POST' });
      setUser(null);
      setVideoSettingsOpen(false);
      setProjects([]);
      setAssets([]);
      setSelected(null);
      setDirectorSeen(false);
      setConversations([]);
    } catch (e) {
      setNotice((e as Error).message);
    }
  }
  if (!ready)
    return (
      <div className="loading-screen">
        <LoaderCircle className="spin" />
        <p>正在打开创作空间…</p>
        {notice && <p role="alert">{notice}</p>}
      </div>
    );
  if (!user)
    return (
      <>
        <Auth
          setup={setup}
          local={local}
          onDone={() => {
            setSetup(false);
            void refresh(true);
          }}
        />
        {notice && (
          <div className="toast" role="status">
            {notice}
          </div>
        )}
      </>
    );
  const project = projects.find((p) => p.id === selected);
  const nav = [
    { id: 'create', name: 'AI 创作', icon: Sparkles },
    { id: 'director', name: 'AI 编导', icon: ScrollText },
    { id: 'editor', name: '视频编辑', icon: Film },
    { id: 'assets', name: '素材库', icon: FolderOpen },
    { id: 'works', name: '我的作品', icon: Clapperboard },
    ...(user.role === 'admin' ? [{ id: 'admin', name: '管理后台', icon: SlidersHorizontal }] : []),
  ];
  return (
    <div className={'app-shell ' + (collapsed ? 'sidebar-collapsed' : '')}>
      <aside className="sidebar">
        <a className="brand" href="/">
          <span className="brand-icon">
            <Clapperboard size={22} />
          </span>
          <span className="brand-name">
            Zomio<small>视频工作台</small>
          </span>
        </a>
        <button className="new-project" onClick={() => void createProject()}>
          <Plus size={19} />
          <span>新建作品</span>
          <span className="shortcut">N</span>
        </button>
        <div className="nav-label">工作空间</div>
        <nav>
          {nav.map((item) => (
            <button
              key={item.id}
              className={tab === item.id ? 'nav-item active' : 'nav-item'}
              onClick={() => {
                if (item.id === 'editor' && !project) void createProject();
                else {
                  if (item.id === 'director') setDirectorSeen(true);
                  setTab(item.id as Tab);
                }
              }}
            >
              <item.icon size={19} />
              <span>{item.name}</span>
              {tab === item.id && <span className="active-dot" />}
            </button>
          ))}
        </nav>
        {conversations.length > 0 && (
          <div className="project-nav director-nav">
            <div className="nav-label">
              最近对话
              <button
                aria-label="新建对话"
                onClick={() => {
                  setDirectorSeen(true);
                  setDirectorOpen({ id: null, nonce: Date.now() });
                  setTab('director');
                }}
              >
                <Plus size={14} />
              </button>
            </div>
            {conversations.slice(0, 5).map((c) => (
              <button
                key={c.id}
                className="project-item"
                onClick={() => {
                  setDirectorSeen(true);
                  setDirectorOpen({ id: c.id, nonce: Date.now() });
                  setTab('director');
                }}
              >
                <span className="project-dot director" />
                <span>{c.title}</span>
              </button>
            ))}
          </div>
        )}
        <div className="project-nav">
          <div className="nav-label">
            最近项目
            <button aria-label="新建项目" onClick={() => void createProject()}>
              <Plus size={14} />
            </button>
          </div>
          {projects.slice(0, 7).map((p) => (
            <button
              key={p.id}
              className={
                selected === p.id && tab === 'editor' ? 'project-item selected' : 'project-item'
              }
              onClick={() => void chooseProject(p.id)}
            >
              <span className="project-dot" />
              <span>{p.name}</span>
            </button>
          ))}
          {!projects.length && <p className="nav-empty">还没有项目，开始创作吧</p>}
        </div>
        <div className="sidebar-bottom">
          <div className="quota-card">
            <div>
              <Sparkles size={17} />
              <span>创作配额</span>
              <strong>
                {user.quota - user.reserved}
                <small> 次可用</small>
              </strong>
            </div>
            <p>
              {user.reserved ? `${user.reserved} 次正在预占 · ` : ''}
              由管理员分配，不等同于供应商费用
            </p>
            <div className="storage-bar">
              <i style={{ width: Math.min(100, (storage / user.storage_limit) * 100) + '%' }} />
            </div>
            <small>
              {size(storage)} / {size(user.storage_limit)} 素材空间
            </small>
          </div>
          <div className="user-block">
            <span className="avatar">{user.name.slice(0, 1)}</span>
            <div>
              <strong>{user.name}</strong>
              <small>{user.role === 'admin' ? '空间管理员' : '创作者'}</small>
            </div>
            <button aria-label="退出登录" title="退出登录" onClick={() => void logout()}>
              <LogOut size={17} />
            </button>
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div>
            <button
              className="icon-button sidebar-toggle"
              aria-label="折叠侧栏"
              onClick={() => setCollapsed(!collapsed)}
            >
              {collapsed ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}
            </button>
            <span className="breadcrumb">
              工作空间 <ChevronRight size={14} />{' '}
              <strong>{nav.find((n) => n.id === tab)?.name}</strong>
            </span>
          </div>
          <div className="header-right">
            {user.role === 'admin' && (
              <button
                className="text-button configure-service-button"
                onClick={() => setVideoSettingsOpen(true)}
              >
                配置视频服务
              </button>
            )}
            <span
              className={'status-pill ' + (health?.configured && health.enabled ? 'enabled' : '')}
            >
              <i />
              {health?.configured
                ? health.enabled
                  ? (health.provider === 'seedance' ? 'Seedance' : 'fal') + ' · 可生成'
                  : '已配置 · 生成已关闭'
                : '视频服务未配置'}
            </span>
            <span className="local-badge">{local ? '本地开发' : '私有工作空间'}</span>
          </div>
        </header>
        <main className="main-content">
          {/* Kept mounted like 编导 and the editor: switching tabs used to reset every setting. */}
          <section hidden={tab !== 'create'} className="create-container">
            <Generate
              userId={user.id}
              availableQuota={user.quota - user.reserved}
              onConfigure={user.role === 'admin' ? () => setVideoSettingsOpen(true) : undefined}
              assets={assets}
              tasks={tasks}
              health={health}
              onRefresh={() => refresh()}
              onUpload={onUpload}
              onEditor={() => (project ? setTab('editor') : void createProject())}
              notify={setNotice}
              seed={seed}
            />
          </section>
          {directorSeen && (
            <section hidden={tab !== 'director'} className="director-container">
              <Director
                userId={user.id}
                isAdmin={user.role === 'admin'}
                visible={tab === 'director'}
                assets={assets}
                tasks={tasks}
                health={health}
                availableQuota={user.quota - user.reserved}
                openRequest={directorOpen}
                onUpload={onUpload}
                onRefresh={() => refresh()}
                onSeed={(prompt) => {
                  setSeed({ prompt, nonce: Date.now() });
                  setTab('create');
                }}
                onOpenProject={(p) => {
                  setProjects((old) => [p, ...old.filter((x) => x.id !== p.id)]);
                  setSelected(p.id);
                  setTab('editor');
                }}
                onConversations={setConversations}
                notify={setNotice}
              />
            </section>
          )}
          {tab === 'assets' && (
            <Library assets={assets} onUpload={onUpload} onDelete={deleteAsset} />
          )}
          <section hidden={tab !== 'editor'} className="editor-container">
            {project && (
              <Editor
                active={tab === 'editor'}
                key={project.id}
                record={project}
                userId={user.id}
                assets={assets}
                onSaved={saved}
                onExport={async (timeline) => {
                  await api('tasks', {
                    method: 'POST',
                    headers: { 'Idempotency-Key': crypto.randomUUID() },
                    body: JSON.stringify({ kind: 'export', input: timeline }),
                  });
                  setNotice('导出已加入后台队列，可在作品中查看');
                  await refresh();
                }}
                onUpload={onUpload}
                notify={setNotice}
                registerSave={(fn) => {
                  saveRef.current = fn;
                }}
              />
            )}
          </section>
          {tab === 'works' && (
            <section className="page-section">
              <div className="page-heading">
                <div>
                  <span className="eyebrow">YOUR COLLECTION</span>
                  <h1>每一帧，都值得留下</h1>
                  <p>你的生成与导出记录。只有完成并验证的视频才会显示为作品。</p>
                </div>
                <button className="primary" onClick={() => setTab('create')}>
                  <Plus size={17} />
                  开始创作
                </button>
              </div>
              <div className="works-grid">
                {assets
                  .filter((a) => a.source !== 'upload')
                  .map((a) => (
                    <article className="work-card" key={a.id}>
                      <video src={'/api/assets/' + a.id + '/content'} controls preload="metadata" />
                      <div className="work-meta">
                        <div className="work-head">
                          <span className="mini-tag">
                            {a.source === 'ai' ? 'AI 生成' : '素材剪辑导出'}
                          </span>
                          <a
                            className="button secondary small"
                            href={'/api/assets/' + a.id + '/content?download=1'}
                          >
                            下载 MP4 <ArrowUpRight size={15} />
                          </a>
                        </div>
                        <h3 title={a.name}>{a.name}</h3>
                        <p>
                          {a.width} × {a.height} · {a.duration.toFixed(1)} 秒 ·{' '}
                          {a.width >= a.height ? '横屏' : '竖屏'}
                        </p>
                      </div>
                    </article>
                  ))}
              </div>
              {!assets.some((a) => a.source !== 'upload') && (
                <div className="empty-state">
                  <Clapperboard size={38} />
                  <h3>第一部作品，等你开拍</h3>
                  <p>生成视频，或把素材加入编辑器并导出。</p>
                </div>
              )}
              <TaskList tasks={tasks} notify={setNotice} refresh={() => refresh()} />
            </section>
          )}
          {tab === 'admin' && user.role === 'admin' && (
            <Admin currentUser={user} notify={setNotice} />
          )}
        </main>
        <footer className="app-footer">
          <span>Zomio 视频工作台</span>
          <span>
            <ShieldCheck size={13} /> 密钥只在服务端 · 素材按账号隔离
          </span>
        </footer>
      </div>
      {videoSettingsOpen && user.role === 'admin' && (
        <VideoServiceDialog
          onClose={() => setVideoSettingsOpen(false)}
          onSaved={() => refresh()}
          onAdmin={() => setTab('admin')}
        />
      )}
      {notice && (
        <div className="toast" role="status">
          {notice}
        </div>
      )}
    </div>
  );
}
// Errors are "what happened\n怎么改：fix\n网关原文：raw". Older rows are a single sentence.
export function TaskError({ text, status }: { text: string; status: string }) {
  const lines = text.split('\n');
  const fix = lines.find((l) => l.startsWith('怎么改：'))?.slice(4);
  const raw = lines.find((l) => l.startsWith('网关原文：'))?.slice(5);
  const title = lines
    .filter((l) => !l.startsWith('怎么改：') && !l.startsWith('网关原文：'))
    .join(' ');
  return (
    <div className={'task-error-box ' + (status === 'uncertain' ? 'pending' : '')} role="alert">
      <p className="task-error-title">{title}</p>
      {fix && (
        <p className="task-error-fix">
          <strong>怎么改</strong>
          {fix}
        </p>
      )}
      {raw && (
        <details>
          <summary>网关原文</summary>
          <code>{raw}</code>
        </details>
      )}
    </div>
  );
}
export function TaskList({
  tasks,
  notify,
  refresh,
}: {
  tasks: VideoTask[];
  notify: (s: string) => void;
  refresh: () => Promise<void>;
}) {
  const labels: Record<string, string> = {
    queued: '排队中',
    submitting: '提交中',
    running: '处理中',
    cancelling: '请求取消中',
    succeeded: '已完成',
    failed: '失败',
    cancelled: '已取消',
    uncertain: '核对中',
  };
  async function resume(id: string) {
    try {
      const r = await api<{ message: string }>('tasks/' + id + '/resume', { method: 'POST' });
      notify(r.message);
      await refresh();
    } catch (e) {
      notify((e as Error).message);
    }
  }
  const spec = (t: VideoTask) => {
    if (t.kind !== 'generation' || !('prompt' in t.input)) return '';
    const i = t.input;
    return [
      i.mode === 'image' ? '图生' : i.mode === 'video' ? '视频生' : '文生',
      i.duration + ' 秒',
      i.resolution?.toUpperCase(),
      i.aspectRatio === 'adaptive' ? '跟随参考图' : i.aspectRatio,
    ]
      .filter(Boolean)
      .join(' · ');
  };
  async function cancel(id: string) {
    try {
      const r = await api<{ message: string }>('tasks/' + id + '/cancel', { method: 'POST' });
      notify(r.message);
      await refresh();
    } catch (e) {
      notify((e as Error).message);
    }
  }
  return (
    <section className="task-section">
      <div className="section-title">
        <h2>
          任务记录 <span>{tasks.length}</span>
        </h2>
        <small>状态自动刷新</small>
      </div>
      {!tasks.length ? (
        <p className="muted task-empty">还没有任务。这里将显示真实的生成与导出进度。</p>
      ) : (
        <div className="task-list">
          {tasks.slice(0, 20).map((t) => (
            <article className="task-row" key={t.id}>
              <span className="task-icon">
                {t.kind === 'generation' ? <Sparkles size={17} /> : <Film size={17} />}
              </span>
              <div className="task-detail">
                <strong>
                  {t.kind === 'generation' ? 'AI 视频生成' : '时间线导出'}
                  {spec(t) && <em className="task-spec">{spec(t)}</em>}
                </strong>
                <small className="task-prompt">
                  {t.input && 'prompt' in t.input
                    ? t.input.prompt
                    : (t.input as { name?: string }).name}
                </small>
                <small>{new Date(t.created_at).toLocaleString('zh-CN')}</small>
                {['queued', 'running', 'submitting', 'cancelling'].includes(t.status) && (
                  <div className="progress-track small">
                    <i style={{ width: Math.max(4, t.progress) + '%' }} />
                  </div>
                )}
                {t.error && <TaskError text={t.error} status={t.status} />}
              </div>
              <span className={'task-status ' + t.status}>
                {labels[t.status]}
                {['running', 'queued'].includes(t.status) && t.progress > 0
                  ? ` ${t.progress}%`
                  : ''}
              </span>
              {t.resumable && (
                <button className="text-button" onClick={() => void resume(t.id)}>
                  重新获取结果
                </button>
              )}
              {t.result_asset_id && (
                <a
                  className="icon-button"
                  aria-label="下载结果"
                  href={'/api/assets/' + t.result_asset_id + '/content?download=1'}
                >
                  <ArrowUpRight size={17} />
                </a>
              )}
              {!['succeeded', 'failed', 'cancelled', 'uncertain', 'cancelling'].includes(
                t.status,
              ) && (
                <button className="text-button" onClick={() => void cancel(t.id)}>
                  取消
                </button>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
