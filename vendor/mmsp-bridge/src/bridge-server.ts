import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import type { BridgeConfig, OaiChatRequest } from './types';
import { UpstreamError } from './types';
import { buildRequest, BadRequest } from './convert';
import { FidelityStore, fidelityContextKey } from './fidelity';
import { TurnTranslator } from './stream';
import { listModels, streamResponse, safeMessage, type CallOptions, type ModelInfo } from './mmsp-client';

export interface Credentials { upstream: string; apiKey: string }
export interface BridgeOptions {
  config: BridgeConfig;
  credentials: Credentials;
  localKey: string;
}

function errorInfo(error: unknown) {
  const status = error instanceof BadRequest ? 400 : error instanceof UpstreamError && error.status && error.status >= 400 && error.status <= 599 ? error.status : 502;
  const code = error instanceof UpstreamError && typeof error.detail?.code === 'string' ? error.detail.code : error instanceof BadRequest ? 'invalid_request' : 'upstream_error';
  return { status, code };
}

async function write(res: ServerResponse, text: string, signal: AbortSignal) {
  if (signal.aborted || res.destroyed) throw new Error('Request cancelled');
  if (!res.write(text)) await once(res, 'drain', { signal });
}

async function readJson(req: IncomingMessage): Promise<OaiChatRequest> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw new BadRequest('Content-Type must be application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new BadRequest('Request body exceeds 8 MiB');
    chunks.push(chunk);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new BadRequest('Invalid JSON request'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BadRequest('Request must be a JSON object');
  return parsed as OaiChatRequest;
}

export class BridgeServer {
  private server: http.Server | null = null;
  private readonly store = new FidelityStore();
  private readonly controllers = new Set<AbortController>();
  private total = 0;
  private lastError: string | null = null;
  private modelsCache: { value: ModelInfo[]; until: number } | null = null;

  private updating = false;
  private successfulChats = 0;

  constructor(private options: BridgeOptions) {}

  setUpdating(value: boolean) {
    if (value && this.controllers.size) throw new Error('当前服务正在处理请求，请在对话结束后再保存。');
    this.updating = value;
  }

  reconfigure(options: BridgeOptions) {
    if (!this.updating || options.config.port !== this.options.config.port) throw new Error('Invalid listener transition');
    this.options = options;
    this.store.clear();
    this.modelsCache = null;
    this.total = this.successfulChats = 0;
    this.lastError = null;
  }

  get baseUrl() { return `http://127.0.0.1:${this.options.config.port}/v1`; }
  status() { return { running: Boolean(this.server?.listening), localBaseUrl: this.baseUrl, requests: this.total, successfulChats: this.successfulChats, active: this.controllers.size, lastError: this.lastError }; }

  async start() {
    if (this.server) return;
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch(() => { if (!res.destroyed) res.destroy(); });
    });
    server.requestTimeout = 30000;
    server.headersTimeout = 15000;
    server.keepAliveTimeout = 1000;
    server.maxConnections = 32;
    server.on('clientError', (_error, socket) => {
      if (!socket.writable || socket.writableEnded) return socket.destroy();
      socket.once('error', () => socket.destroy());
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    server.listen(this.options.config.port, '127.0.0.1');
    try { await once(server, 'listening'); } catch (error) { server.close(); throw error; }
    server.on('error', () => { this.lastError = 'Local listener error'; });
    this.server = server;
  }

  async stop() {
    for (const controller of this.controllers) controller.abort(new Error('Bridge stopped'));
    const server = this.server;
    this.server = null;
    this.store.clear();
    this.modelsCache = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private callOptions(signal?: AbortSignal): CallOptions {
    return { baseUrl: this.options.credentials.upstream, apiKey: this.options.credentials.apiKey, timeoutMs: this.options.config.timeoutMs, signal };
  }

  private authorize(req: IncomingMessage) {
    const value = req.headers.authorization;
    if (typeof value !== 'string') return false;
    const expected = Buffer.from(`Bearer ${this.options.localKey}`);
    const actual = Buffer.from(value);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  private respondError(res: ServerResponse, error: unknown, statusOverride?: number) {
    if (res.destroyed || res.writableEnded) return;
    const { status, code } = errorInfo(error);
    const message = safeMessage(error, [this.options.credentials.apiKey, this.options.localKey]);
    this.lastError = error instanceof UpstreamError && error.status ? `HTTP ${error.status} · ${message}` : message;
    const json = JSON.stringify({ error: { message, type: status === 400 ? 'invalid_request_error' : 'api_error', code } });
    if (res.headersSent) {
      res.end(`data: ${json}\n\ndata: [DONE]\n\n`);
    } else {
      res.writeHead(statusOverride ?? status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(json);
    }
  }

  async models(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (this.modelsCache && this.modelsCache.until > Date.now()) return structuredClone(this.modelsCache.value);
    const models = await listModels(this.callOptions(signal));
    if (!signal?.aborted) this.modelsCache = { value: models, until: Date.now() + this.options.config.modelsCacheMs };
    return structuredClone(models);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (this.updating) {
      res.writeHead(503, { 'Retry-After': '2', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '服务正在更新，请稍后重试。' } }));
      req.resume();
      return;
    }
    if (!this.authorize(req)) {
      this.respondError(res, new Error('本机连接密钥不正确。请在插件页复制本机连接密钥，填入 AiCode 供应商的 API Key 栏。上游 MMSP Key 只填在插件页。'), 401);
      req.resume();
      return;
    }
    const path = req.url?.split('?')[0];
    if (!((req.method === 'GET' && path === '/v1/models') || (req.method === 'POST' && path === '/v1/chat/completions'))) {
      this.respondError(res, new Error('Use /v1/models or /v1/chat/completions; Responses API is not supported'), 404);
      req.resume();
      return;
    }
    if (this.controllers.size >= 8) {
      res.setHeader('Retry-After', '2');
      this.respondError(res, new Error('Local bridge concurrency limit reached'), 503);
      req.resume();
      return;
    }
    const controller = new AbortController();
    this.controllers.add(controller);
    this.total++;
    const closed = () => controller.abort(new Error('Client disconnected'));
    res.once('close', closed);
    const cancelRead = () => { if (!req.complete) req.destroy(new Error('Request cancelled')); };
    controller.signal.addEventListener('abort', cancelRead, { once: true });
    const timeout = setTimeout(() => controller.abort(new Error('Bridge request timed out')), this.options.config.timeoutMs);
    timeout.unref();
    try {
      if (path === '/v1/models') {
        const models = await this.models(controller.signal);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ object: 'list', data: models }));
      } else {
        const body = await readJson(req);
        if (controller.signal.aborted) throw controller.signal.reason;
        const current = this.options;
        await this.chat(body, req, res, controller.signal);
        const markSent = () => { if (this.options === current) this.successfulChats++; };
        if (res.writableFinished) markSent();
        else if (!res.destroyed) res.once('finish', markSent);
      }
      this.lastError = null;
    } catch (error) {
      this.respondError(res, error);
    } finally {
      controller.abort();
      clearTimeout(timeout);
      controller.signal.removeEventListener('abort', cancelRead);
      res.removeListener('close', closed);
      this.controllers.delete(controller);
    }
  }

  private async chat(body: OaiChatRequest, req: IncomingMessage, res: ServerResponse, signal: AbortSignal) {
    if (body.stream !== undefined && typeof body.stream !== 'boolean') throw new BadRequest('stream must be a boolean');
    if (body.stream_options !== undefined && (!body.stream_options || typeof body.stream_options !== 'object' || Array.isArray(body.stream_options))) throw new BadRequest('stream_options must be an object');
    const session = req.headers['x-mmsp-session-id'] ?? req.headers['x-aicode-session-id'];
    if (session !== undefined && (typeof session !== 'string' || session.length > 256)) throw new BadRequest('Invalid session id');
    const scope = typeof session === 'string' && session ? createHash('sha256').update(JSON.stringify([this.options.credentials.upstream, this.options.credentials.apiKey, session])).digest('hex') : undefined;
    const built = buildRequest(body, { config: this.options.config, store: this.store, sessionId: scope, scope });
    const translator = new TurnTranslator(built.model, this.options.config.reasoningField);
    let endChunks: unknown[] = [];
    const toolChunks: unknown[] = [];
    const historyKey = fidelityContextKey(built.messages, built.config.system_prompt ?? '');
    const stream = body.stream === true;
    let heartbeat: NodeJS.Timeout | undefined;
    const start = () => {
      if (res.headersSent) return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    };
    const upstream = this.callOptions(signal);
    if (stream) upstream.onOpen = () => {
      heartbeat = setInterval(() => {
        if (signal.aborted || res.destroyed || res.writableEnded) return;
        start();
        if (res.writableLength < 65536) res.write(': keep-alive\n\n');
      }, 10000);
      heartbeat.unref();
    };
    try {
      for await (const event of streamResponse({ model: built.model, messages: built.messages, config: built.config }, upstream)) {
        const chunks = translator.push(event);
        if (event.event_type === 'stop') { endChunks = chunks; continue; }
        if (!stream) continue;
        for (const chunk of chunks) {
          if (chunk.choices?.some((choice: { delta?: { tool_calls?: unknown[] } }) => choice.delta?.tool_calls)) {
            toolChunks.push(chunk);
          } else {
            start();
            await write(res, `data: ${JSON.stringify(chunk)}\n\n`, signal);
          }
        }
      }
      const result = translator.result();
      const names = result.toolCalls.map(call => call.name);
      this.store.remember(result.model, result.text, result.toolCalls.map(call => call.id), result.toolCalls.map(call => call.arguments), result.items, scope, names, historyKey);
      if (stream) {
        start();
        for (const chunk of toolChunks) await write(res, `data: ${JSON.stringify(chunk)}\n\n`, signal);
        for (const chunk of endChunks) await write(res, `data: ${JSON.stringify(chunk)}\n\n`, signal);
        if (body.stream_options?.include_usage) await write(res, `data: ${JSON.stringify(translator.usageChunk())}\n\n`, signal);
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(translator.toCompletion()));
      }
    } finally { if (heartbeat) clearInterval(heartbeat); }
  }
}
