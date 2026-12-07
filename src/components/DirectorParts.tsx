'use client';
// Small pieces of the AI 编导 page: safe markdown, model picker, creative brief bar.
import { useState, useEffect, useRef, Fragment, type ReactNode } from 'react';
import { ChevronDown, Check, Eye, Brain, Search, Wand2, NotebookPen, X } from 'lucide-react';
import { RATIOS, type Brief, type ChatModelInfo } from '@/shared/director';

/** Minimal markdown → React elements (no HTML injection): headings, lists, bold, code. */
export function Markdown({ text }: { text: string }) {
  const inline = (s: string, key: string): ReactNode[] =>
    s
      .split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
      .map((part, i) =>
        part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
          <strong key={key + i}>{part.slice(2, -2)}</strong>
        ) : part.startsWith('`') && part.endsWith('`') && part.length > 2 ? (
          <code key={key + i}>{part.slice(1, -1)}</code>
        ) : (
          <Fragment key={key + i}>{part}</Fragment>
        ),
      );
  const blocks: ReactNode[] = [];
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      blocks.push(<h4 key={i}>{inline(h[2], 'h' + i)}</h4>);
      i++;
      continue;
    }
    if (/^\s*([-*•]|\d+[.、)])\s+/.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*([-*•]|\d+[.、)])\s+/.test(lines[i])) {
        items.push(
          <li key={i}>{inline(lines[i].replace(/^\s*([-*•]|\d+[.、)])\s+/, ''), 'l' + i)}</li>,
        );
        i++;
      }
      blocks.push(ordered ? <ol key={'o' + i}>{items}</ol> : <ul key={'u' + i}>{items}</ul>);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      blocks.push(<pre key={'t' + i}>{rows.join('\n')}</pre>);
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s|\s*([-*•]|\d+[.、)])\s|\s*\|)/.test(lines[i])
    )
      para.push(lines[i++]);
    blocks.push(
      <p key={'p' + i}>
        {para.map((l, n) => (
          <Fragment key={n}>
            {n > 0 && <br />}
            {inline(l, 'p' + i + '-' + n)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return <div className="dr-md">{blocks}</div>;
}

function useOutside(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);
  return ref;
}

export function ModelPicker({
  models,
  value,
  auto,
  needsVision,
  error,
  onChange,
}: {
  models: ChatModelInfo[];
  value: string;
  auto: { polish: string; script: string };
  needsVision: boolean;
  error?: string | null;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useOutside(open, () => setOpen(false));
  const current = models.find((m) => m.id === value);
  const pinned = models.filter((m) => m.pinned);
  const rest = models.filter(
    (m) => !m.pinned && (!q || m.id.toLowerCase().includes(q.toLowerCase())),
  );
  const pct = (m: ChatModelInfo) =>
    m.quota ? `本窗口剩 ${Math.max(0, 100 - m.quota.percent)}%` : '';
  const row = (m: ChatModelInfo) => {
    const blocked = m.disabled ? '管理员已停用' : needsVision && !m.vision ? '不能看图' : '';
    return (
      <button
        type="button"
        key={m.id}
        role="option"
        aria-selected={value === m.id}
        disabled={!!blocked}
        className={'dr-model-row ' + (value === m.id ? 'on' : '')}
        onClick={() => {
          onChange(m.id);
          setOpen(false);
        }}
      >
        <span className="dr-model-main">
          <strong>{m.id}</strong>
          {(m.note || blocked) && <small>{blocked || m.note}</small>}
        </span>
        <span className="dr-model-tags">
          {m.vision && (
            <i title="能看图">
              <Eye size={12} />
            </i>
          )}
          {m.thinking && (
            <i title="会先思考再回答">
              <Brain size={12} />
            </i>
          )}
          {pct(m) && <em>{pct(m)}</em>}
        </span>
        {value === m.id && <Check size={15} className="dr-model-check" />}
      </button>
    );
  };
  return (
    <div className="dr-model" ref={ref}>
      <button
        type="button"
        className="dr-model-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={error || '选择文本模型'}
        onClick={() => setOpen(!open)}
      >
        <Wand2 size={14} />
        <span>{value === 'auto' ? '自动' : current?.id || value}</span>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="dr-model-panel" role="listbox" aria-label="文本模型">
          {error && <p className="dr-model-error">{error}</p>}
          <button
            type="button"
            role="option"
            aria-selected={value === 'auto'}
            className={'dr-model-row auto ' + (value === 'auto' ? 'on' : '')}
            onClick={() => {
              onChange('auto');
              setOpen(false);
            }}
          >
            <span className="dr-model-main">
              <strong>自动</strong>
              <small>
                优化提示词用 {auto.polish}；写分镜、看图、拆视频用 {auto.script}
              </small>
            </span>
            {value === 'auto' && <Check size={15} className="dr-model-check" />}
          </button>
          {pinned.length > 0 && <div className="dr-model-group">常用</div>}
          {pinned.map(row)}
          {models.some((m) => !m.pinned) && (
            <>
              <div className="dr-model-group">
                更多模型
                <label className="dr-model-search">
                  <Search size={12} />
                  <input
                    value={q}
                    placeholder="搜索"
                    onChange={(e) => setQ(e.target.value)}
                    aria-label="搜索模型"
                  />
                </label>
              </div>
              {rest.map(row)}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function BriefBar({ brief, onSave }: { brief: Brief; onSave: (b: Brief) => void }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Brief>(brief);
  useEffect(() => setDraft(brief), [brief]);
  const chips = [
    brief.topic && brief.topic,
    brief.audience && '给 ' + brief.audience,
    brief.duration && brief.duration + ' 秒',
    brief.ratio,
    brief.tone,
  ].filter(Boolean) as string[];
  if (!open)
    return (
      <button type="button" className="dr-brief" onClick={() => setOpen(true)}>
        <NotebookPen size={14} />
        <strong>创作简报</strong>
        {chips.length ? (
          chips.map((c) => <span key={c}>{c}</span>)
        ) : (
          <small>写上主题、时长和画幅，换技能、改分镜时事实不会跑偏</small>
        )}
      </button>
    );
  const set = (k: keyof Brief, v: string) =>
    setDraft({
      ...draft,
      [k]:
        k === 'duration'
          ? v
            ? Math.max(1, Math.min(600, Math.round(Number(v)) || 0)) || undefined
            : undefined
          : v || undefined,
    });
  return (
    <form
      className="dr-brief-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(
          Object.fromEntries(
            Object.entries(draft).filter(([, v]) => v !== undefined && v !== ''),
          ) as Brief,
        );
        setOpen(false);
      }}
    >
      <div className="dr-brief-head">
        <strong>
          <NotebookPen size={14} /> 创作简报
        </strong>
        <button
          type="button"
          className="icon-button"
          aria-label="收起"
          onClick={() => setOpen(false)}
        >
          <X size={15} />
        </button>
      </div>
      <label className="wide">
        主题 / 商品
        <input
          value={draft.topic || ''}
          maxLength={200}
          onChange={(e) => set('topic', e.target.value)}
          placeholder="例如：一款户外折叠露营椅"
        />
      </label>
      <label>
        给谁看
        <input
          value={draft.audience || ''}
          maxLength={100}
          onChange={(e) => set('audience', e.target.value)}
          placeholder="例如：周末露营的年轻人"
        />
      </label>
      <label>
        总时长（秒）
        <input
          type="number"
          min={1}
          max={600}
          value={draft.duration ?? ''}
          onChange={(e) => set('duration', e.target.value)}
          placeholder="15"
        />
      </label>
      <label>
        画幅
        <select value={draft.ratio || ''} onChange={(e) => set('ratio', e.target.value)}>
          <option value="">不限</option>
          {RATIOS.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </label>
      <label>
        调性
        <input
          value={draft.tone || ''}
          maxLength={100}
          onChange={(e) => set('tone', e.target.value)}
          placeholder="例如：轻松、治愈"
        />
      </label>
      <div className="dr-brief-actions">
        <button type="submit" className="primary small">
          保存简报
        </button>
      </div>
    </form>
  );
}
