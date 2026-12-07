import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = {
  title: 'Zomio · AI 视频创作',
  description: '从一个想法，到一部作品。AI 视频生成与多轨创作工作台。',
};
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
