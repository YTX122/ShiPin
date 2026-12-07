'use client';
export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main style={{ padding: 60 }}>
      <h1>工作台暂时遇到问题</h1>
      <p>你的服务端项目不会因此被删除。可以重新加载，或检查本地服务是否正常运行。</p>
      <button onClick={reset}>重新加载</button>
    </main>
  );
}
