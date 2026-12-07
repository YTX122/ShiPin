'use client';
import { useState, useRef, useEffect } from 'react';
import {
  Search,
  Star,
  Plus,
  Pencil,
  Trash2,
  EyeOff,
  Eye,
  Upload,
  X,
  Users,
  Check,
} from 'lucide-react';
import type { Asset } from '@/shared/types';
import type { Skill, SkillCategory } from '@/shared/skills';
import { RATIOS } from '@/shared/director';
import { api, mediaUrl } from './client';

type Tab = 'all' | 'fav' | 'mine';
const count = (n: number) =>
  n >= 10000 ? (n / 10000).toFixed(1) + 'w' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);

export function SkillCover({ skill }: { skill: Skill }) {
  if (skill.coverAssetId)
    return (
      <span className="dr-skill-cover">
        <CoverImage skill={skill} />
        <em>{skill.kind === 'image' ? '图片' : '视频'}</em>
      </span>
    );
  const [a, b] = skill.palette || ['#262b31', '#4a525b'];
  return (
    <span
      className="dr-skill-cover glyph"
      style={{ background: `linear-gradient(135deg, ${a}, ${b})` }}
    >
      <b>{skill.glyph || skill.title.slice(0, 1)}</b>
      <em>{skill.kind === 'image' ? '图片' : '视频'}</em>
    </span>
  );
}
/** Cover served by the skill route: it works for other members' published skills too. */
function CoverImage({ skill }: { skill: Skill }) {
  const [broken, setBroken] = useState(false);
  if (broken) return null;
  return (
    <img
      src={`/api/director/skills/${skill.id}/cover?v=${encodeURIComponent(skill.updatedAt || '')}`}
      alt=""
      loading="lazy"
      onError={() => setBroken(true)}
    />
  );
}

export default function SkillLibrary({
  skills,
  categories,
  activeId,
  isAdmin,
  assets,
  videoModels,
  onApply,
  onChanged,
  onUpload,
  notify,
}: {
  skills: Skill[];
  categories: readonly SkillCategory[];
  activeId: string | null;
  isAdmin: boolean;
  assets: Asset[];
  /** Selectable video model IDs from the configured video service. */
  videoModels: string[];
  onApply: (s: Skill) => void;
  onChanged: () => Promise<void>;
  onUpload: (f: FileList | File[]) => Promise<Asset[]>;
  notify: (s: string) => void;
}) {
  const [tab, setTab] = useState<Tab>('all');
  const [cat, setCat] = useState<string>('推荐');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<Skill | 'new' | null>(null);
  const list = skills
    .filter((s) =>
      tab === 'fav' ? s.favorite : tab === 'mine' ? s.mine : s.published && (!s.hidden || isAdmin),
    )
    .filter((s) => cat === '推荐' || s.category === cat)
    .filter((s) => !q || (s.title + s.summary + s.author).toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) =>
      tab === 'mine'
        ? b.updatedAt.localeCompare(a.updatedAt)
        : b.uses - a.uses || Number(b.builtin) - Number(a.builtin),
    );
  async function favorite(s: Skill) {
    try {
      await api(`director/skills/${s.id}/favorite`, {
        method: 'POST',
        body: JSON.stringify({ on: !s.favorite }),
      });
      await onChanged();
    } catch (e) {
      notify((e as Error).message);
    }
  }
  async function remove(s: Skill) {
    if (!confirm(`删除技能「${s.title}」？已经用它的对话会改成不用技能。`)) return;
    try {
      await api(`director/skills/${s.id}`, { method: 'DELETE' });
      await onChanged();
      notify('已删除');
    } catch (e) {
      notify((e as Error).message);
    }
  }
  async function moderate(s: Skill) {
    try {
      await api(`director/skills/${s.id}/moderate`, {
        method: 'POST',
        body: JSON.stringify({ hidden: !s.hidden }),
      });
      await onChanged();
      notify(s.hidden ? '已恢复展示' : '已对其他成员隐藏');
    } catch (e) {
      notify((e as Error).message);
    }
  }
  return (
    <section className="dr-skills" aria-label="技能库">
      <div className="dr-skills-head">
        <div className="dr-tabs" role="tablist">
          {(
            [
              ['all', 'Skill'],
              ['fav', '收藏'],
              ['mine', '我的'],
            ] as [Tab, string][]
          ).map(([id, name]) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              className={tab === id ? 'on' : ''}
              onClick={() => setTab(id)}
            >
              {name}
            </button>
          ))}
        </div>
        <div className="dr-skills-tools">
          <label className="dr-search">
            <input
              value={q}
              placeholder="搜索 Skill"
              onChange={(e) => setQ(e.target.value)}
              aria-label="搜索技能"
            />
            <Search size={15} />
          </label>
          <button className="secondary small" onClick={() => setEditing('new')}>
            <Plus size={15} /> 创建技能
          </button>
        </div>
      </div>
      <div className="chip-row dr-cats" role="radiogroup" aria-label="技能分类">
        {['推荐', ...categories].map((c) => (
          <button
            key={c}
            role="radio"
            aria-checked={cat === c}
            className={'chip ' + (cat === c ? 'on' : '')}
            onClick={() => setCat(c)}
          >
            {c}
          </button>
        ))}
      </div>
      {list.length ? (
        <div className="dr-skill-grid">
          {list.map((s) => (
            <article
              key={s.id}
              className={
                'dr-skill ' +
                (activeId === s.id ? 'active' : '') +
                (s.hidden ? ' hidden-skill' : '')
              }
            >
              <button
                className="dr-skill-body"
                onClick={() => onApply(s)}
                title={activeId === s.id ? '当前对话正在用' : '用这个技能'}
              >
                <SkillCover skill={s} />
                <span className="dr-skill-text">
                  <strong>
                    {s.title}
                    {activeId === s.id && (
                      <span className="mini-tag">
                        <Check size={11} /> 使用中
                      </span>
                    )}
                    {s.mine && !s.published && <span className="mini-tag">草稿</span>}
                    {s.hidden && <span className="mini-tag warn">已隐藏</span>}
                  </strong>
                  <small>{s.summary}</small>
                  <span className="dr-skill-meta">
                    <span className="avatar tiny">{s.author.slice(0, 1)}</span>
                    {s.author}
                    <i>·</i>
                    <Users size={12} /> {count(s.uses)}
                  </span>
                </span>
              </button>
              <div className="dr-skill-actions">
                <button
                  className={'icon-button ' + (s.favorite ? 'faved' : '')}
                  aria-label={s.favorite ? '取消收藏' : '收藏'}
                  title={s.favorite ? '取消收藏' : '收藏'}
                  onClick={() => void favorite(s)}
                >
                  <Star size={15} />
                </button>
                {s.mine && (
                  <>
                    <button
                      className="icon-button"
                      aria-label="编辑"
                      title="编辑"
                      onClick={() => setEditing(s)}
                    >
                      <Pencil size={15} />
                    </button>
                    <button
                      className="icon-button"
                      aria-label="删除"
                      title="删除"
                      onClick={() => void remove(s)}
                    >
                      <Trash2 size={15} />
                    </button>
                  </>
                )}
                {isAdmin && !s.builtin && !s.mine && s.published && (
                  <button
                    className="icon-button"
                    aria-label={s.hidden ? '恢复展示' : '隐藏'}
                    title={s.hidden ? '恢复展示' : '对其他成员隐藏'}
                    onClick={() => void moderate(s)}
                  >
                    {s.hidden ? <Eye size={15} /> : <EyeOff size={15} />}
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      ) : (
        <p className="muted dr-skills-empty">
          {tab === 'fav'
            ? '还没有收藏。点技能卡右上角的星标收藏。'
            : tab === 'mine'
              ? '还没有自己的技能。点「创建技能」把你常用的拍法存下来。'
              : '没有找到匹配的技能。'}
        </p>
      )}
      {editing && (
        <SkillEditor
          skill={editing === 'new' ? null : editing}
          categories={categories}
          assets={assets}
          videoModels={videoModels}
          onUpload={onUpload}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            setTab('mine');
            await onChanged();
          }}
          notify={notify}
        />
      )}
    </section>
  );
}

function SkillEditor({
  skill,
  categories,
  assets,
  videoModels,
  onUpload,
  onClose,
  onSaved,
  notify,
}: {
  skill: Skill | null;
  categories: readonly SkillCategory[];
  assets: Asset[];
  videoModels: string[];
  onUpload: (f: FileList | File[]) => Promise<Asset[]>;
  onClose: () => void;
  onSaved: () => Promise<void>;
  notify: (s: string) => void;
}) {
  const [f, setF] = useState({
    title: skill?.title || '',
    category: (skill?.category || categories[0]) as SkillCategory,
    kind: skill?.kind || 'video',
    summary: skill?.summary || '',
    instructions: skill?.instructions || '',
    coverAssetId: skill?.coverAssetId || null,
    preferredModel: skill?.preferredModel || null,
    defaultDuration: skill?.defaultDuration || null,
    defaultRatio: skill?.defaultRatio || null,
    published: skill?.published ?? false,
  });
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  // A freshly uploaded cover is previewed from a local object URL: the parent's asset list only
  // refreshes a moment later, and the stored cover is served by the skill route until then.
  const [preview, setPreview] = useState<string | null>(null);
  // Kept as a string so typing "1" then "5" is not clamped to 4 after the first keystroke.
  const [durationText, setDurationText] = useState(
    skill?.defaultDuration ? String(skill.defaultDuration) : '',
  );
  const file = useRef<HTMLInputElement>(null);
  const images = assets.filter((a) => a.kind === 'image');
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview]);
  function parseDuration(text: string) {
    const n = Number(text);
    return text.trim() && Number.isFinite(n) ? Math.max(4, Math.min(600, Math.round(n))) : null;
  }
  function commitDuration() {
    const value = parseDuration(durationText);
    setF((x) => ({ ...x, defaultDuration: value }));
    setDurationText(value ? String(value) : '');
  }
  async function save() {
    setBusy(true);
    try {
      await api(skill ? `director/skills/${skill.id}` : 'director/skills', {
        method: skill ? 'PUT' : 'POST',
        body: JSON.stringify({ ...f, defaultDuration: parseDuration(durationText) }),
      });
      notify(
        f.published ? '已保存并发布，空间里的成员都能看到和使用' : '已保存为草稿，只有你能看到',
      );
      await onSaved();
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={skill ? '编辑技能' : '创建技能'}
    >
      <div className="modal dr-skill-editor">
        <div className="panel-heading">
          <h2>{skill ? '编辑技能' : '创建技能'}</h2>
          <button className="icon-button" aria-label="关闭" onClick={onClose}>
            <X size={17} />
          </button>
        </div>
        <div className="panel-body">
          <div className="dr-editor-grid">
            <div className="dr-editor-cover">
              <button
                type="button"
                className="ref-add"
                disabled={uploading}
                onClick={() => file.current?.click()}
              >
                {uploading ? (
                  <Upload size={20} className="spin" />
                ) : preview || f.coverAssetId ? (
                  <img src={preview || mediaUrl(f.coverAssetId!)} alt="封面" />
                ) : (
                  <Upload size={20} />
                )}
                <strong>
                  {uploading ? '正在上传…' : f.coverAssetId ? '更换封面' : '上传封面'}
                </strong>
                <small>不传就用分类配色</small>
              </button>
              <input
                ref={file}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                onChange={async (e) => {
                  // Read the files BEFORE clearing the input: resetting `value` empties the
                  // live FileList, which used to make this handler return early every time.
                  const picked = e.target.files ? Array.from(e.target.files) : [];
                  e.target.value = '';
                  if (!picked.length) return;
                  setUploading(true);
                  try {
                    const [a] = await onUpload(picked);
                    if (a?.kind !== 'image') {
                      notify('封面只能用图片（PNG / JPG / WebP）');
                      return;
                    }
                    setPreview(null);
                    setF((x) => ({ ...x, coverAssetId: a.id }));
                  } catch (err) {
                    notify((err as Error).message);
                  } finally {
                    setUploading(false);
                  }
                }}
              />
              <select
                aria-label="从素材库选封面"
                value={f.coverAssetId || ''}
                onChange={(e) => {
                  setPreview(null);
                  setF({ ...f, coverAssetId: e.target.value || null });
                }}
              >
                <option value="">{images.length ? '或从素材库选' : '素材库里还没有图片'}</option>
                {images.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="dr-editor-fields">
              <label>
                名称
                <input
                  value={f.title}
                  maxLength={30}
                  onChange={(e) => setF({ ...f, title: e.target.value })}
                  placeholder="例如：赛博夜景摩托"
                />
              </label>
              <div className="form-grid">
                <label>
                  分类
                  <select
                    value={f.category}
                    onChange={(e) => setF({ ...f, category: e.target.value as SkillCategory })}
                  >
                    {categories.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                </label>
                <label>
                  类型
                  <select
                    value={f.kind}
                    onChange={(e) => setF({ ...f, kind: e.target.value as 'video' | 'image' })}
                  >
                    <option value="video">视频</option>
                    <option value="image">图片</option>
                  </select>
                </label>
              </div>
              <label>
                一句话简介
                <input
                  value={f.summary}
                  maxLength={80}
                  onChange={(e) => setF({ ...f, summary: e.target.value })}
                  placeholder="出现在卡片上，最多 80 字"
                />
              </label>
            </div>
          </div>
          <label>
            技能正文 <span className="muted">{f.instructions.length} / 4000</span>
            <textarea
              className="dr-editor-text"
              value={f.instructions}
              maxLength={4000}
              onChange={(e) => setF({ ...f, instructions: e.target.value })}
              placeholder={
                '写清楚这个风格怎么拍，编导会照着写脚本。比如：\n- 结构：开场钩子 → 2 个卖点 → 收尾\n- 景别与运镜：多用特写和慢推\n- 光线与色调：冷色夜景，霓虹轮廓光\n- 台词风格：短句、口语化'
              }
            />
          </label>
          <div className="form-grid three">
            <label>
              推荐模型
              <select
                value={f.preferredModel || ''}
                onChange={(e) => setF({ ...f, preferredModel: e.target.value || null })}
              >
                <option value="">不指定</option>
                {videoModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
                {f.preferredModel && !videoModels.includes(f.preferredModel) && (
                  <option value={f.preferredModel}>{f.preferredModel}（当前不可用）</option>
                )}
              </select>
              <small className="muted">
                {videoModels.length
                  ? '来自视频服务里已验证的模型；不指定就用创作页选的那个。'
                  : '还没有可选的视频模型：先在「配置视频服务」里验证密钥并读取模型。'}
              </small>
            </label>
            <label>
              默认总时长（秒）
              <input
                type="number"
                inputMode="numeric"
                min={4}
                max={600}
                step={1}
                value={durationText}
                onChange={(e) => setDurationText(e.target.value.replace(/[^\d]/g, ''))}
                onBlur={commitDuration}
                placeholder="不指定"
              />
            </label>
            <label>
              默认画幅
              <select
                value={f.defaultRatio || ''}
                onChange={(e) => setF({ ...f, defaultRatio: e.target.value || null })}
              >
                <option value="">不指定</option>
                {RATIOS.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
          </div>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={f.published}
              onChange={(e) => setF({ ...f, published: e.target.checked })}
            />
            <span>
              发布到技能库：空间里的成员都能看到卡片并使用。技能正文只有你自己能看到，别人只能用。
            </span>
          </label>
          <div className="dr-editor-actions">
            <button className="secondary" onClick={onClose}>
              取消
            </button>
            <button
              className="primary"
              disabled={
                busy || !f.title.trim() || !f.summary.trim() || f.instructions.trim().length < 20
              }
              onClick={() => void save()}
            >
              {busy ? '正在保存…' : f.published ? '保存并发布' : '保存草稿'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
