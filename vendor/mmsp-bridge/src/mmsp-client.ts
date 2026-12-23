import type { MmspEvent, MmspRequest } from './types';
import { UpstreamError } from './types';

export interface CallOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOpen?: () => void;
}

export interface ModelInfo {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  context_window?: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function nonChatModelKind(model: string): string | null {
  const id = model.trim().toLowerCase();
  if (/(?:^|[-/_])asr(?:$|[-/_])|transcribe/i.test(id)) return 'speech recognition (ASR)';
  if (/(?:^|[-/_])tts(?:$|[-/_])|speech/i.test(id)) return 'speech synthesis (TTS)';
  if (/embedding/i.test(id)) return 'embedding';
  if (/(?:^|[-/_])(?:search|fetch)(?:$|[-/_])/i.test(id)) return 'web search/fetch tool';
  if (/nano-banana|(?:^|[-/_])image(?:$|[-/_])|seedream/i.test(id)) return 'image generation';
  if (/gemini-omni-1\.2-flash|(?:^|[-/_])video(?:$|[-/_])/i.test(id)) return 'video generation';
  return null;
}

export function normalizeBaseUrl(raw: string): string {
  let url: URL;
  if (!/^https?:\/\//i.test(raw.trim()) || /[?#\\\s]/.test(raw.trim())) throw new Error('Invalid MMSP Base URL');
  try { url = new URL(raw.trim()); } catch { throw new Error('Invalid MMSP Base URL'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' && !loopback) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('MMSP Base URL requires HTTPS (HTTP only on loopback), without credentials, query or fragment');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  if (/\/(stream|models|chat\/completions|responses)$/i.test(url.pathname)) {
    throw new Error('Enter the MMSP Base URL, not an inference or models route');
  }
  return url.toString().replace(/\/+$/, '');
}

export function safeMessage(error: unknown, secrets: string[] = []): string {
  let message = error instanceof Error ? error.message : 'MMSP request failed';
  for (const key of secrets) {
    if (key) message = message.split(key).join('[redacted]');
  }
  return message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/[\r\n\x00-\x1f]+/g, ' ').slice(0, 600);
}

function upstreamError(payload: unknown, status: number | null, apiKey: string): UpstreamError {
  const inner = record(payload) && 'error' in payload ? payload.error : payload;
  const obj = record(inner) ? inner : {};
  const type = typeof obj.type === 'string' && !obj.type.includes(apiKey) && /^[a-zA-Z0-9_.-]{1,80}$/.test(obj.type) ? obj.type : 'UpstreamError';
  const message = typeof obj.message === 'string' ? obj.message : typeof inner === 'string' ? inner : `MMSP HTTP ${status ?? 'stream'} error`;
  const detail: Record<string, unknown> = {};
  for (const key of ['code', 'parameter']) {
    if (typeof obj[key] === 'string' && !(obj[key] as string).includes(apiKey) && /^[a-zA-Z0-9_.-]{1,80}$/.test(obj[key] as string)) detail[key] = obj[key];
  }
  const ownStatus = typeof obj.status === 'number' && Number.isInteger(obj.status) ? obj.status : null;
  return new UpstreamError(safeMessage(new Error(message), [apiKey]), status ?? ownStatus, type, detail);
}

async function readLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<string> {
  if (!body) throw new Error('MMSP response body missing');
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) throw new Error('MMSP response size limit exceeded');
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function open(options: CallOptions, route: string, request?: MmspRequest) {
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason ?? new Error('Request cancelled'));
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => controller.abort(new Error('MMSP request timed out')), options.timeoutMs ?? 180000);
  timeout.unref();
  const dispose = () => {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', abort);
    controller.abort();
  };
  try {
    const response = await fetch(normalizeBaseUrl(options.baseUrl) + route, {
      method: request ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        Accept: request ? 'text/event-stream' : 'application/json',
        ...(request ? { 'Content-Type': 'application/json' } : {}),
      },
      body: request ? JSON.stringify(request) : undefined,
      signal: controller.signal,
      redirect: 'manual',
    });
    return { response, dispose, controller };
  } catch (error) {
    dispose();
    const reason = error instanceof Error && record(error.cause) ? error.cause.code : undefined;
    const prefix = typeof reason === 'string' && /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|CERT_HAS_EXPIRED)$/.test(reason) ? `${reason}: ` : '';
    throw new Error(prefix + safeMessage(error, [options.apiKey]));
  }
}

export async function* sseData(body: ReadableStream<Uint8Array>, limit = 4 * 1024 * 1024): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '';
  let data: string[] = [];
  let size = 0;
  let afterCR = false;
  let first = true;
  const takeLine = (): string | undefined => {
    if (!line) {
      const event = data.length ? data.join('\n') : undefined;
      data = [];
      size = 0;
      return event;
    }
    if (line.startsWith('data:')) {
      const value = line.slice(5).replace(/^ /, '');
      size += Buffer.byteLength(value) + 1;
      if (size > limit) throw new Error('SSE event size limit exceeded');
      data.push(value);
    }
    line = '';
    return undefined;
  };
  try {
    for (;;) {
      const next = await reader.read();
      let text = next.done ? decoder.decode() : decoder.decode(next.value, { stream: true });
      if (first && text) { first = false; text = text.replace(/^\uFEFF/, ''); }
      for (const char of text) {
        if (afterCR && char === '\n') { afterCR = false; continue; }
        afterCR = char === '\r';
        if (char === '\r' || char === '\n') {
          const event = takeLine();
          if (event !== undefined) yield event;
        } else {
          line += char;
          if (line.length > limit) throw new Error('SSE line size limit exceeded');
        }
      }
      if (next.done) break;
    }
    if (line || data.length) throw new Error('Incomplete SSE event at end of stream');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function* streamResponse(body: MmspRequest, options: CallOptions): AsyncGenerator<MmspEvent> {
  const { response, dispose, controller } = await open(options, '/stream', body);
  try {
    if (response.status !== 200) {
      const text = await readLimited(response.body, 65536);
      let payload: unknown;
      try { payload = JSON.parse(text); } catch { payload = {}; }
      throw upstreamError(payload, response.status, options.apiKey);
    }
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream') || !response.body) {
      throw new Error('MMSP response Content-Type must be text/event-stream');
    }
    options.onOpen?.();
    let stopped = false;
    for await (const data of sseData(response.body)) {
      if (data === '[DONE]') break;
      let value: unknown;
      try { value = JSON.parse(data); } catch { throw new Error('MMSP SSE event contains invalid JSON'); }
      if (!record(value)) throw new Error('MMSP SSE event must be an object');
      if ('error' in value) throw upstreamError(value, null, options.apiKey);
      if (stopped) throw new Error('MMSP event received after stop');
      if (value.role !== 'assistant' || !['delta', 'stop'].includes(String(value.event_type)) || !Array.isArray(value.content_items)) {
        throw new Error('Invalid MMSP event structure');
      }
      stopped = value.event_type === 'stop';
      yield value as unknown as MmspEvent;
    }
    if (!stopped) throw new Error('MMSP stream ended before stop');
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally { dispose(); }
}

export async function listModels(options: CallOptions): Promise<ModelInfo[]> {
  const { response, dispose, controller } = await open({ ...options, timeoutMs: Math.min(options.timeoutMs ?? 30000, 30000) }, '/models');
  try {
    const text = await readLimited(response.body, response.status === 200 ? 4 * 1024 * 1024 : 65536);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch {
      if (response.status !== 200) throw upstreamError({}, response.status, options.apiKey);
      throw new Error('MMSP models HTTP 200: invalid JSON');
    }
    if (response.status !== 200) throw upstreamError(parsed, response.status, options.apiKey);
    if (!record(parsed) || !Array.isArray(parsed.data) || parsed.data.length > 2000) throw new Error('Invalid MMSP model list');
    const ids = new Set<string>();
    const all = parsed.data.map((row: unknown) => {
      if (!record(row) || typeof row.id !== 'string' || !row.id || row.id.length > 200 || ids.has(row.id)) throw new Error('Invalid MMSP model entry');
      ids.add(row.id);
      const model: ModelInfo = { id: row.id, object: 'model', created: typeof row.created === 'number' && Number.isSafeInteger(row.created) ? row.created : 0, owned_by: typeof row.owned_by === 'string' ? row.owned_by : 'mmsp' };
      if (typeof row.context_window === 'number' && Number.isSafeInteger(row.context_window) && row.context_window > 0) model.context_window = row.context_window;
      return model;
    });
    return all.filter(model => nonChatModelKind(model.id) === null);
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally { dispose(); }
}
