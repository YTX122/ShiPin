'use client';
import { useState, useRef } from 'react';
import {
  Upload,
  FolderOpen,
  Search,
  Trash2,
  Music2,
  Film,
  Download,
  Image as ImageIcon,
} from 'lucide-react';
import type { Asset } from '@/shared/types';
import { size, mediaUrl } from './client';
export default function Library({
  assets,
  onUpload,
  onDelete,
}: {
  assets: Asset[];
  onUpload: (f: FileList) => Promise<unknown>;
  onDelete: (a: Asset) => Promise<void>;
}) {
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  async function upload(files: FileList) {
    setBusy(true);
    try {
      await onUpload(files);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="page-section">
      <div className="page-heading">
        <div>
          <span className="eyebrow">YOUR CREATIVE MATERIALS</span>
          <h1>
            素材，是故事的起点
            <span className="heading-dot" aria-hidden="true" />
          </h1>
          <p>私有素材库。上传仅存入本站，不会自动发送至生成服务。</p>
        </div>
        <button className="primary" disabled={busy} onClick={() => file.current?.click()}>
          <Upload size={17} />
          {busy ? '正在校验上传…' : '上传素材'}
        </button>
        <input
          ref={file}
          type="file"
          multiple
          hidden
          accept="image/png,image/jpeg,image/webp,video/mp4,video/webm,video/quicktime,audio/mpeg,audio/wav,audio/ogg,audio/mp4,audio/flac"
          onChange={(e) => {
            if (e.target.files) void upload(e.target.files);
            e.target.value = '';
          }}
        />
      </div>
      <div
        className="upload-drop"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          void upload(e.dataTransfer.files);
        }}
      >
        <Upload size={24} />
        <div>
          <strong>拖入素材，让创作开始</strong>
          <p>图片、视频或音频 · 单个文件最大 4 GB · 视频／音频最长 30 分钟</p>
        </div>
        <button className="secondary" onClick={() => file.current?.click()}>
          选择文件
        </button>
      </div>
      <div className="library-toolbar">
        <div className="filter-tabs">
          {[
            ['all', '全部'],
            ['video', '视频'],
            ['image', '图片'],
            ['audio', '音频'],
          ].map(([v, n]) => (
            <button key={v} className={filter === v ? 'active' : ''} onClick={() => setFilter(v)}>
              {n}
            </button>
          ))}
        </div>
        <label className="search-box">
          <Search size={16} />
          <input
            placeholder="搜索素材"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
      </div>
      <div className="asset-grid">
        {assets
          .filter(
            (a) =>
              (filter === 'all' || a.kind === filter) &&
              a.name.toLowerCase().includes(search.toLowerCase()),
          )
          .map((a) => (
            <article className="asset-card" key={a.id}>
              <div className="asset-visual">
                {a.kind === 'image' ? (
                  <img src={mediaUrl(a.id)} alt={a.name} />
                ) : a.kind === 'video' ? (
                  <video src={mediaUrl(a.id)} preload="metadata" controls />
                ) : (
                  <div className="audio-art">
                    <Music2 size={35} />
                    <audio src={mediaUrl(a.id)} controls preload="metadata" />
                  </div>
                )}
                <span className="asset-source">
                  {a.source === 'upload' ? '上传素材' : a.source === 'ai' ? 'AI 生成' : '剪辑导出'}
                </span>
              </div>
              <div className="asset-info">
                <h3 title={a.name}>{a.name}</h3>
                <p>
                  {a.kind === 'image' ? `${a.width} × ${a.height}` : `${a.duration.toFixed(1)} 秒`}{' '}
                  · {size(a.bytes)}
                </p>
                <div>
                  <a
                    aria-label={'下载 ' + a.name}
                    className="icon-button"
                    href={mediaUrl(a.id) + '?download=1'}
                  >
                    <Download size={16} />
                  </a>
                  <button
                    aria-label={'删除 ' + a.name}
                    className="icon-button danger"
                    onClick={() => void onDelete(a)}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>
            </article>
          ))}
      </div>
      {!assets.length && (
        <div className="empty-state">
          <FolderOpen size={36} />
          <h3>给灵感一点素材</h3>
          <p>上传你的图片、视频和声音，它们会安全地保存在这里。</p>
        </div>
      )}
    </section>
  );
}
