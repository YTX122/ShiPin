export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
export async function api<T = Record<string, unknown>>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set('x-zomio-request', '1');
  if (options.body && !(options.body instanceof FormData) && !(options.body instanceof Blob))
    headers.set('Content-Type', 'application/json');
  const response = await fetch('/api/' + path, { ...options, headers, credentials: 'same-origin' });
  const data = await response.json();
  if (!response.ok) throw new ApiError(data.error || '请求失败', response.status);
  return data;
}
export const mediaUrl = (id: string) => `/api/assets/${id}/content`;
/** POST that answers with NDJSON events (one JSON object per line). */
export async function apiStream(
  path: string,
  payload: unknown,
  onEvent: (e: Record<string, unknown>) => void,
  signal?: AbortSignal,
) {
  const response = await fetch('/api/' + path, {
    method: 'POST',
    headers: { 'x-zomio-request': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'same-origin',
    signal,
  });
  if (!response.ok || !response.body) {
    let message = '请求失败';
    try {
      message = (await response.json()).error || message;
    } catch {}
    throw new ApiError(message, response.status);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) onEvent(JSON.parse(line));
    }
  }
  if (buffer.trim()) onEvent(JSON.parse(buffer));
}
export function size(bytes: number) {
  return bytes >= 1024 ** 3
    ? (bytes / 1024 ** 3).toFixed(1) + ' GB'
    : bytes >= 1024 ** 2
      ? (bytes / 1024 ** 2).toFixed(1) + ' MB'
      : Math.round(bytes / 1024) + ' KB';
}
