// codex-mmsp-bridge: local OpenAI Responses API adapter for Codex.
// Chain: Codex (Responses API) -> this adapter (:8792) -> mmsp-bridge (:8791, Chat Completions)
//        -> MMSP /stream -> https://go.penguin.ooo/api/v1
// Optional: when Codex exposes the built-in web_search tool, the adapter gives the model an
// internal `web_search` function tool and answers it via the upstream `deepseek-search` model
// (MMSP webtool.done -> webdata), so Codex sees only the final answer text.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { BridgeServer } = require('../dist/bridge.cjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const ADAPTER_PORT = cfg.adapterPort || 8792;
const BRIDGE_PORT = cfg.bridgePort || 8791;
const LOCAL_KEY = cfg.localKey || 'local-mmsp-bridge-key';
const LOG_FILE = path.join(ROOT, 'bridge.log');
const SEARCH_MODEL = cfg.searchModel || 'deepseek-search';
const MAX_SEARCH_ROUNDS = typeof cfg.maxSearchRounds === 'number' ? cfg.maxSearchRounds : 3;
const SEARCH_PROXY = cfg.searchProxy !== false;

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
}

// ---------- start mmsp-bridge (vendor/mmsp-bridge, MIT) ----------
const bridgeConfig = {
  upstream: cfg.upstream || 'https://go.penguin.ooo/api/v1',
  port: BRIDGE_PORT,
  host: '127.0.0.1',
  autoStart: true,
  thinking: 'auto',
  reasoningField: 'reasoning_content',
  replayThinking: true,
  temperature: 'drop',
  maxTokensCap: typeof cfg.maxTokensCap === 'number' ? cfg.maxTokensCap : 8192,
  extraHeaders: {},
  timeoutMs: typeof cfg.timeoutMs === 'number' ? cfg.timeoutMs : 180000,
  modelsCacheMs: 300000,
};
const bridge = new BridgeServer({
  config: bridgeConfig,
  credentials: { upstream: bridgeConfig.upstream, apiKey: cfg.apiKey },
  localKey: LOCAL_KEY,
});
await bridge.start();
log(`bridge listening http://127.0.0.1:${BRIDGE_PORT}/v1 (upstream ${bridgeConfig.upstream})`);

// ---------- web search via upstream deepseek-search (MMSP /stream -> webtool.done) ----------
function runSearch(query) {
  return new Promise((resolve) => {
    const base = String(bridgeConfig.upstream).replace(/\/+$/, '');
    let u;
    try { u = new URL(base + '/stream'); } catch { resolve('web_search failed: bad upstream URL'); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const body = JSON.stringify({
      model: SEARCH_MODEL,
      messages: [{ role: 'user', content_items: [{ type: 'text.done', text: query }] }],
      config: {},
    });
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + cfg.apiKey,
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'codex-mmsp-bridge/0.1',
      },
    }, (resp) => {
      if (resp.statusCode !== 200) {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => {
          const t = Buffer.concat(chunks).toString('utf8').slice(0, 200);
          log(`search HTTP ${resp.statusCode} body=${t.slice(0, 120)}`);
          resolve(`web_search failed: HTTP ${resp.statusCode}`);
        });
        return;
      }
      let buf = '';
      let dataLines = [];
      let webdata = null;
      const flush = () => {
        if (dataLines.length === 0) return;
        const data = dataLines.join('\n');
        dataLines = [];
        if (data.trim() === '[DONE]') return;
        let o;
        try { o = JSON.parse(data); } catch { return; }
        if (o.error) { log(`search upstream error ${JSON.stringify(o.error).slice(0, 200)}`); return; }
        for (const it of Array.isArray(o.content_items) ? o.content_items : []) {
          if (it && it.type === 'webtool.done' && Array.isArray(it.webdata)) webdata = it.webdata;
        }
      };
      resp.on('data', (c) => {
        buf += c.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (line === '') { flush(); continue; }
          if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
      });
      resp.on('end', () => {
        if (buf.trim()) {
          const line = buf.trim();
          if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        flush();
        const list = Array.isArray(webdata) ? webdata.slice(0, 8) : [];
        log(`search query="${String(query).slice(0, 60)}" results=${list.length}`);
        if (list.length === 0) { resolve(`No web search results for "${query}".`); return; }
        const fmt = list.map((r, i) => {
          const title = String(r.title || '').trim();
          const url = String(r.url || '').trim();
          const content = String(r.content || '').trim().slice(0, 2000);
          return `[${i + 1}] ${title}${url ? '\nURL: ' + url : ''}\n${content}`;
        }).join('\n\n');
        resolve(`Web search results for "${query}" (${list.length} results):\n\n${fmt}`);
      });
      resp.on('error', (e) => resolve('web_search failed: ' + e.message));
    });
    req.setTimeout(60000, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => { log(`search request error: ${e.message}`); resolve('web_search failed: ' + e.message); });
    req.end(body);
  });
}

// ---------- Responses -> Chat Completions request conversion ----------
function textParts(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') {
      if (typeof p.text === 'string' && p.text.length > 0) parts.push({ type: 'text', text: p.text });
    } else if (p.type === 'input_image' || p.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : (p.image_url && p.image_url.url);
      if (typeof url === 'string' && url.length > 0) {
        parts.push({ type: 'image_url', image_url: (p.image_url && typeof p.image_url === 'object' && p.image_url.detail && p.image_url.detail !== 'auto') ? { url, detail: p.image_url.detail } : { url } });
      }
    }
  }
  return parts;
}

function joinedText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => (p && typeof p === 'object' && typeof p.text === 'string') ? p.text : '').join('');
}

function isoToolOutputString(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    const t = joinedText(output);
    return t || JSON.stringify(output);
  }
  if (output && typeof output === 'object') {
    if (typeof output.content === 'string') return output.content;
    if (Array.isArray(output.content)) return joinedText(output.content);
  }
  return JSON.stringify(output ?? '');
}

const WEB_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'web_search',
    description: 'Search the web for current or externally verifiable information. Returns a ranked list of web results (title, url, summary). Call this when the user asks you to search, or when the answer depends on recent events, live facts, prices, versions or documentation.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query, in the language most likely to find good results.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
};

function responsesToChat(body) {
  const messages = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    messages.push({ role: 'system', content: body.instructions });
  }
  const input = typeof body.input === 'string'
    ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: body.input }] }]
    : (Array.isArray(body.input) ? body.input : []);

  for (const item of input) {
    if (typeof item === 'string') { messages.push({ role: 'user', content: item }); continue; }
    if (!item || typeof item !== 'object') continue;
    const t = item.type;
    if (t === 'message' || (!t && item.role)) {
      const role = item.role;
      if (role === 'user' || role === 'system' || role === 'developer') {
        const parts = textParts(item.content);
        if (parts.length === 0) continue;
        messages.push({ role, content: parts });
      } else if (role === 'assistant') {
        const text = joinedText(item.content);
        if (text) messages.push({ role: 'assistant', content: text });
      }
      continue;
    }
    if (t === 'function_call') {
      let last = messages[messages.length - 1];
      if (!last || last.role !== 'assistant') { last = { role: 'assistant', content: null }; messages.push(last); }
      if (!Array.isArray(last.tool_calls)) last.tool_calls = [];
      last.tool_calls.push({
        id: String(item.call_id || ''),
        type: 'function',
        function: {
          name: String(item.name || ''),
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
        },
      });
      continue;
    }
    if (t === 'function_call_output') {
      messages.push({ role: 'tool', tool_call_id: String(item.call_id || ''), content: isoToolOutputString(item.output) });
      continue;
    }
    // reasoning / item_reference / web_search_call / custom_tool_call*: ignored
  }

  const chat = {
    model: body.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };

  let wantsWebSearch = false;
  const tools = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'web_search') { wantsWebSearch = true; continue; }
    if (t.type !== 'function' || typeof t.name !== 'string') continue;
    const fn = { name: t.name };
    if (typeof t.description === 'string') fn.description = t.description;
    fn.parameters = (t.parameters && typeof t.parameters === 'object') ? t.parameters : { type: 'object', properties: {} };
    tools.push({ type: 'function', function: fn });
  }
  if (wantsWebSearch && SEARCH_PROXY) tools.push(WEB_SEARCH_TOOL);
  if (tools.length > 0) {
    chat.tools = tools;
    const tc = body.tool_choice;
    if (tc === 'auto' || tc === 'none' || tc === 'required') chat.tool_choice = tc;
    else if (tc && typeof tc === 'object' && typeof tc.name === 'string') chat.tool_choice = { type: 'function', function: { name: tc.name } };
  }

  const effort = body.reasoning && typeof body.reasoning.effort === 'string' ? body.reasoning.effort.toLowerCase() : null;
  if (effort && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) chat.reasoning_effort = effort;
  if (typeof body.max_output_tokens === 'number' && body.max_output_tokens > 0) chat.max_tokens = body.max_output_tokens;
  return chat;
}

// ---------- Chat Completions SSE chunks -> Responses API SSE events ----------
class ResponsesEmitter {
  constructor(res, model) {
    this.res = res;
    this.model = model;
    this.id = 'resp_' + crypto.randomBytes(12).toString('hex');
    this.createdAt = Math.floor(Date.now() / 1000);
    this.seq = 0;
    this.nextIndex = 0;
    this.items = [];
    this.text = null;
    this.headersWritten = false;
    this.started = false;
  }
  ensureHeaders() {
    if (this.headersWritten || this.res.headersSent) return;
    this.headersWritten = true;
    this.res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
  }
  send(type, payload) {
    if (this.res.writableEnded) return;
    this.ensureHeaders();
    this.res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: this.seq++, ...payload })}\n\n`);
  }
  envelope(status, extra = {}) {
    return {
      id: this.id, object: 'response', created_at: this.createdAt, status, model: this.model,
      output: this.items.slice(), parallel_tool_calls: true, tool_choice: 'auto', ...extra,
    };
  }
  start() {
    if (this.started) return;
    this.started = true;
    const extra = { error: null, incomplete_details: null, instructions: null, metadata: {}, usage: null };
    this.send('response.created', { response: this.envelope('in_progress', extra) });
    this.send('response.in_progress', { response: this.envelope('in_progress', extra) });
  }
  ensureText() {
    if (this.text) return;
    this.start();
    const itemId = 'msg_' + crypto.randomBytes(10).toString('hex');
    const idx = this.nextIndex++;
    this.text = { id: itemId, index: idx, buffer: '' };
    this.send('response.output_item.added', { output_index: idx, item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
    this.send('response.content_part.added', { item_id: itemId, output_index: idx, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  }
  onTextDelta(delta) {
    this.ensureText();
    this.text.buffer += delta;
    this.send('response.output_text.delta', { item_id: this.text.id, output_index: this.text.index, content_index: 0, delta, logprobs: [] });
  }
  finishText() {
    if (!this.text) return;
    const t = this.text; this.text = null;
    const full = t.buffer;
    const msgItem = { id: t.id, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: full, annotations: [] }] };
    this.send('response.output_text.done', { item_id: t.id, output_index: t.index, content_index: 0, text: full, logprobs: [] });
    this.send('response.content_part.done', { item_id: t.id, output_index: t.index, content_index: 0, part: { type: 'output_text', text: full, annotations: [] } });
    this.send('response.output_item.done', { output_index: t.index, item: msgItem });
    this.items.push(msgItem);
  }
  onToolCall(tc) {
    this.start();
    const idx = this.nextIndex++;
    const itemId = 'fc_' + crypto.randomBytes(10).toString('hex');
    const args = typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {});
    const callId = String(tc.id || ('call_' + crypto.randomBytes(8).toString('hex')));
    const name = String(tc.name || '');
    this.send('response.output_item.added', { output_index: idx, item: { id: itemId, type: 'function_call', status: 'in_progress', arguments: '', call_id: callId, name } });
    for (let i = 0; i < args.length; i += 256) {
      this.send('response.function_call_arguments.delta', { item_id: itemId, output_index: idx, delta: args.slice(i, i + 256) });
    }
    this.send('response.function_call_arguments.done', { item_id: itemId, output_index: idx, arguments: args });
    const item = { id: itemId, type: 'function_call', status: 'completed', arguments: args, call_id: callId, name };
    this.send('response.output_item.done', { output_index: idx, item });
    this.items.push(item);
  }
  hasOutput() { return this.text !== null || this.items.length > 0; }
  complete(usage) {
    this.start();
    this.finishText();
    if (!this.hasOutput()) this.onTextDelta('（未生成回答）');
    this.finishText();
    const prompt = usage?.prompt_tokens ?? 0;
    const completion = usage?.completion_tokens ?? 0;
    const u = {
      input_tokens: prompt,
      input_tokens_details: { cached_tokens: usage?.prompt_tokens_details?.cached_tokens ?? 0 },
      output_tokens: completion,
      output_tokens_details: { reasoning_tokens: usage?.completion_tokens_details?.reasoning_tokens ?? 0 },
      total_tokens: usage?.total_tokens ?? (prompt + completion),
    };
    this.send('response.completed', { response: this.envelope('completed', { output: this.items.slice(), usage: u, error: null, incomplete_details: null }) });
    this.res.end();
  }
  fail(message) {
    if (this.res.writableEnded) return;
    if (!this.headersWritten && !this.res.headersSent) {
      this.res.writeHead(502, { 'Content-Type': 'application/json' });
      this.res.end(JSON.stringify({ error: { message, type: 'api_error' } }));
      return;
    }
    const err = { code: 'upstream_error', message };
    this.send('response.failed', { response: this.envelope('failed', { error: err, usage: null, incomplete_details: null }) });
    this.res.end();
  }
}

// ---------- adapter HTTP server ----------
function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function errorJson(res, status, message, type = 'invalid_request_error') {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: { message, type } }));
}

// One Chat Completions streaming round against the local mmsp-bridge.
// Emits text deltas into the Responses emitter as they arrive; collects tool calls and usage.
function bridgeRound(baseChat, messages, sessionId, emitter) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ ...baseChat, messages });
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    const upReq = http.request({
      host: '127.0.0.1', port: BRIDGE_PORT, path: '/v1/chat/completions', method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + LOCAL_KEY,
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
        'Content-Length': Buffer.byteLength(payload),
        ...(sessionId ? { 'X-MMSP-Session-Id': sessionId } : {}),
      },
    }, (upRes) => {
      if (upRes.statusCode !== 200) {
        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish({ ok: false, status: upRes.statusCode || 502, contentType: upRes.headers['content-type'] || 'application/json', body: text });
        });
        return;
      }
      emitter.start();
      let buf = '';
      let usage = null;
      let sseData = [];
      const toolCalls = [];
      const flushEvent = () => {
        if (sseData.length === 0) return;
        const data = sseData.join('\n');
        sseData = [];
        if (data.trim() === '[DONE]') return;
        let chunk;
        try { chunk = JSON.parse(data); } catch { return; }
        if (chunk.error) {
          log(`bridge stream error: ${JSON.stringify(chunk.error).slice(0, 300)}`);
          finish({ ok: false, streamError: chunk.error.message || JSON.stringify(chunk.error) });
          return;
        }
        if (chunk.usage) usage = chunk.usage;
        const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
        if (!choice) return;
        const delta = choice.delta || {};
        if (typeof delta.content === 'string' && delta.content.length > 0) emitter.onTextDelta(delta.content);
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            toolCalls.push({
              id: tc.id || tc.call_id || '',
              name: tc.function?.name || tc.name || '',
              arguments: tc.function?.arguments ?? tc.arguments ?? '',
            });
          }
        }
      };
      upRes.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (line === '') { flushEvent(); continue; }
          if (line.startsWith('data:')) sseData.push(line.slice(5).trimStart());
        }
      });
      upRes.on('end', () => {
        if (buf.trim()) {
          const line = buf.trim();
          if (line.startsWith('data:')) sseData.push(line.slice(5).trimStart());
          flushEvent();
        }
        finish({ ok: true, toolCalls, usage });
      });
      upRes.on('error', (e) => { log('bridge stream read error: ' + e.message); finish({ ok: false, streamError: e.message }); });
    });
    upReq.on('error', (e) => { log('bridge request error: ' + e.message); finish({ ok: false, status: 502, body: JSON.stringify({ error: { message: 'local mmsp bridge unreachable: ' + e.message, type: 'api_error' } }) }); });
    upReq.end(payload);
  });
}

async function handleResponses(req, res) {
  const raw = await readBody(req);
  let body;
  try { body = JSON.parse(raw); } catch { return errorJson(res, 400, 'invalid JSON body'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return errorJson(res, 400, 'body must be a JSON object');
  if (body.stream !== true) return errorJson(res, 400, 'only stream=true is supported by this adapter');

  let chat;
  try { chat = responsesToChat(body); } catch (e) { return errorJson(res, 400, 'request conversion failed: ' + e.message); }
  if (!Array.isArray(chat.messages) || chat.messages.length === 0) return errorJson(res, 400, 'no translatable messages');

  const sessionId = String(req.headers['session-id'] || body.prompt_cache_key || '').slice(0, 256);
  const searchOn = SEARCH_PROXY && Array.isArray(chat.tools) && chat.tools.some((t) => t.function && t.function.name === 'web_search');
  log(`POST /v1/responses model=${chat.model} msgs=${chat.messages.length} tools=${chat.tools ? chat.tools.length : 0} effort=${chat.reasoning_effort || '-'} bytes=${raw.length} session=${sessionId.slice(0, 12)}${searchOn ? ' web_search=on' : ''}`);

  const emitter = new ResponsesEmitter(res, chat.model);
  let messages = chat.messages;
  let usage = null;

  for (let round = 0; round <= MAX_SEARCH_ROUNDS; round++) {
    const r = await bridgeRound(chat, messages, sessionId, emitter);
    if (!r.ok) {
      if (r.streamError) { emitter.fail(r.streamError); return; }
      log(`bridge error status=${r.status} body=${String(r.body || '').slice(0, 300)}`);
      if (!emitter.headersWritten && !res.headersSent) {
        res.writeHead(r.status || 502, { 'Content-Type': r.contentType || 'application/json' });
        res.end(r.body || '');
      } else {
        emitter.fail(`bridge error ${r.status}: ${String(r.body || '').slice(0, 200)}`);
      }
      return;
    }
    usage = r.usage || usage;
    const webCalls = r.toolCalls.filter((tc) => tc.name === 'web_search' && searchOn);
    const otherCalls = r.toolCalls.filter((tc) => tc.name !== 'web_search');

    if (webCalls.length > 0 && otherCalls.length === 0 && round < MAX_SEARCH_ROUNDS) {
      emitter.finishText(); // close any preamble message before continuing
      messages = messages.concat([{
        role: 'assistant', content: null,
        tool_calls: webCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: 'web_search', arguments: tc.arguments } })),
      }]);
      for (const tc of webCalls) {
        let args = {};
        try { args = JSON.parse(tc.arguments || '{}'); } catch {}
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        const text = query ? await runSearch(query) : 'web_search requires a non-empty "query" string.';
        messages.push({ role: 'tool', tool_call_id: tc.id, content: text });
      }
      continue;
    }

    for (const tc of otherCalls) emitter.onToolCall(tc);
    emitter.complete(usage);
    return;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    if (req.method === 'GET' && p === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
    if (req.method === 'GET' && p === '/v1/models') {
      // Proxy the bridge's model list (it filters to chat models from the upstream /models).
      const up = http.request({ host: '127.0.0.1', port: BRIDGE_PORT, path: '/v1/models', method: 'GET', headers: { 'Authorization': 'Bearer ' + LOCAL_KEY } }, (upRes) => {
        res.writeHead(upRes.statusCode || 502, { 'Content-Type': upRes.headers['content-type'] || 'application/json' });
        upRes.pipe(res);
      });
      up.on('error', () => errorJson(res, 502, 'local mmsp bridge unreachable', 'api_error'));
      up.end();
      return;
    }
    if (req.method === 'POST' && p === '/v1/responses') { await handleResponses(req, res); return; }
    errorJson(res, 404, `unknown route ${req.method} ${p}`);
  } catch (e) {
    log('adapter error: ' + (e && e.stack || e));
    if (!res.headersSent) errorJson(res, 500, String(e && e.message || e), 'api_error');
    else try { res.end(); } catch {}
  }
});
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.on('error', (e) => { log(`adapter listen error: ${e && e.message || e}`); process.exit(1); });
server.listen(ADAPTER_PORT, '127.0.0.1', () => log(`adapter listening http://127.0.0.1:${ADAPTER_PORT}/v1 (Responses API)`));

process.on('uncaughtException', (e) => log('uncaughtException: ' + (e && e.stack || e)));
process.on('unhandledRejection', (e) => log('unhandledRejection: ' + (e && e.stack || e)));
