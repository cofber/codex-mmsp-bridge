import type {
  BridgeConfig,
  MmspConfig,
  MmspItem,
  MmspMessage,
  OaiChatRequest,
  OaiMessage,
  OaiPart,
  OaiToolCall,
} from './types';
import { fidelityContextKey } from './fidelity';
import type { FidelityStore } from './fidelity';
import { nonChatModelKind } from './mmsp-client';

export interface BuiltRequest {
  model: string;
  messages: MmspMessage[];
  config: MmspConfig;
  dropped: string[];
  optional: string[];
}

export class BadRequest extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequest';
  }
}

const REASONING_LEVELS: Record<string, string> = {
  none: 'none',
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(message: string): never {
  throw new BadRequest(message);
}

function isPartArray(value: unknown): value is OaiPart[] {
  return Array.isArray(value);
}

function contentParts(value: unknown): (string | OaiPart)[] {
  if (typeof value === 'string') return value ? [value] : [];
  if (value === null || value === undefined) return [];
  if (!isPartArray(value)) fail('message content has an unsupported shape');
  for (const part of value) {
    if (!isRecord(part)) fail('message content contains an invalid part');
  }
  return value;
}

function imageUrl(value: unknown): string {
  const url = typeof value === 'string'
    ? value
    : isRecord(value) && typeof value.url === 'string'
      ? value.url
      : '';
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      if (parsed.hostname && !parsed.username && !parsed.password) return url;
    } catch {
      fail('image_url requires a valid HTTP(S) URL or image data URI');
    }
  }
  const dataUri = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if (dataUri && dataUri[1].length % 4 === 0) return url;
  fail('image_url requires a valid HTTP(S) URL or image data URI');
}

function contentItems(value: unknown): MmspItem[] {
  const items: MmspItem[] = [];
  for (const part of contentParts(value)) {
    if (typeof part === 'string') {
      items.push({ type: 'text.done', text: part });
      continue;
    }
    if (!isRecord(part) || typeof part.type !== 'string') fail('message content contains an invalid part');
    if (part.type === 'text') {
      if (Object.keys(part).some((key) => key !== 'type' && key !== 'text')) fail('text content part has unsupported fields');
      if (typeof part.text !== 'string') fail('text content must be a string');
      if (part.text.length > 0) items.push({ type: 'text.done', text: part.text });
      continue;
    }
    if (part.type === 'image_url') {
      if (Object.keys(part).some((key) => key !== 'type' && key !== 'image_url')) fail('image content part has unsupported fields');
      const imageValue: unknown = part.image_url;
      if (isRecord(imageValue) && imageValue.detail !== undefined && imageValue.detail !== 'auto') {
        fail('non-default image detail is unsupported');
      }
      items.push({ type: 'image_url.done', image_url: imageUrl(part.image_url) });
      continue;
    }
    fail('message content type is unsupported');
  }
  return items;
}

function parseToolArguments(value: unknown): string {
  if (typeof value !== 'string') fail('tool arguments must be a JSON object');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    fail('tool arguments must be valid JSON object text');
  }
  if (!isRecord(parsed)) fail('tool arguments must encode a JSON object');
  return value;
}

function readToolCalls(value: unknown): OaiToolCall[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('assistant tool_calls must be an array');
  return value.map((candidate) => {
    if (!isRecord(candidate) || !isRecord(candidate.function)) fail('assistant tool call is invalid');
    if (Object.keys(candidate).some((key) => !['id', 'type', 'index', 'function'].includes(key)) ||
        Object.keys(candidate.function).some((key) => !['name', 'arguments'].includes(key))) fail('assistant tool call contains unsupported fields');
    if (candidate.index !== undefined && (!Number.isSafeInteger(candidate.index) || (candidate.index as number) < 0)) fail('tool call index is invalid');
    if (candidate.type !== undefined && candidate.type !== 'function') fail('only function tool calls are supported');
    if (typeof candidate.id !== 'string' || !candidate.id) fail('tool call id is required');
    if (typeof candidate.function.name !== 'string' || !candidate.function.name) fail('tool function name is required');
    parseToolArguments(candidate.function.arguments);
    return candidate as unknown as OaiToolCall;
  });
}

function schemaObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) fail('tool schema must be an object');
  return value;
}

function readTools(request: OaiChatRequest): NonNullable<MmspConfig['tools']> | undefined {
  if (request.tools !== undefined && request.functions !== undefined) fail('tools and legacy functions cannot be combined');
  const definitions: { name: string; description?: string; parameters?: unknown }[] = [];
  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools)) fail('tools must be an array');
    for (const candidate of request.tools) {
      if (!isRecord(candidate) || candidate.type !== 'function' || !isRecord(candidate.function)) {
        fail('only function tool schemas are supported');
      }
      if (Object.keys(candidate).some((key) => !['type', 'function'].includes(key)) ||
          Object.keys(candidate.function).some((key) => !['name', 'description', 'parameters', 'strict'].includes(key))) {
        fail('tool schema contains unsupported fields');
      }
      if (candidate.function.strict === true) fail('strict function schemas are unsupported');
      definitions.push(candidate.function as unknown as { name: string; description?: string; parameters?: unknown });
    }
  } else if (request.functions !== undefined) {
    if (!Array.isArray(request.functions)) fail('functions must be an array');
    for (const candidate of request.functions) {
      if (!isRecord(candidate) || Object.keys(candidate).some((key) => !['name', 'description', 'parameters'].includes(key))) {
        fail('legacy function schema contains unsupported fields');
      }
      definitions.push(candidate as unknown as { name: string; description?: string; parameters?: unknown });
    }
  }

  const names = new Set<string>();
  const tools = definitions.map((definition) => {
    if (!isRecord(definition) || typeof definition.name !== 'string' || !definition.name.trim()) fail('tool name is required');
    if (names.has(definition.name)) fail('tool names must be unique');
    names.add(definition.name);
    if (definition.description !== undefined && typeof definition.description !== 'string') fail('tool description must be a string');
    const parameters = definition.parameters === undefined
      ? { type: 'object', properties: {} }
      : schemaObject(definition.parameters);
    if (parameters.type !== undefined && parameters.type !== 'object') fail('tool parameters schema must describe an object');
    if (parameters.properties !== undefined && !isRecord(parameters.properties)) fail('tool schema properties must be an object');
    if (parameters.required !== undefined && (!Array.isArray(parameters.required) ||
        parameters.required.some((field) => typeof field !== 'string'))) fail('tool schema required must be a string array');
    return {
      name: definition.name,
      description: typeof definition.description === 'string' ? definition.description : '',
      parameters,
    };
  });
  return tools.length > 0 ? tools : undefined;
}

function readToolChoice(request: OaiChatRequest): MmspConfig['tool_choice'] | undefined {
  if (request.tool_choice !== undefined && request.function_call !== undefined) fail('tool_choice and legacy function_call cannot be combined');
  const choice: unknown = request.tool_choice ?? request.function_call;
  if (choice === undefined) return undefined;
  if (choice === 'auto' || choice === 'required' || choice === 'none') return choice;
  if (isRecord(choice) && Object.keys(choice).length === 1 && isRecord(choice.function) &&
      Object.keys(choice.function).length === 1 && typeof choice.function.name === 'string' && choice.function.name) {
    return [choice.function.name];
  }
  if (isRecord(choice) && Object.keys(choice).length === 1 && typeof choice.name === 'string' && choice.name) return [choice.name];
  fail('tool_choice is unsupported');
}

function readThinkingLevel(request: OaiChatRequest, settings: BridgeConfig): string | undefined {
  let requestedLevel: string | undefined;
  if (request.reasoning_effort !== undefined) {
    if (typeof request.reasoning_effort !== 'string') fail('reasoning_effort is invalid');
    requestedLevel = REASONING_LEVELS[request.reasoning_effort.toLowerCase()];
    if (requestedLevel === undefined) fail('reasoning_effort is unsupported');
  }
  if (request.thinking !== undefined) {
    if (!isRecord(request.thinking) || typeof request.thinking.type !== 'string' ||
        Object.keys(request.thinking).some((key) => key !== 'type')) fail('thinking is unsupported');
    if (request.thinking.type === 'disabled') requestedLevel = 'none';
    else if (request.thinking.type === 'enabled') requestedLevel = 'medium';
    else fail('thinking mode is unsupported');
  }
  return settings.thinking === 'off' ? 'none' : requestedLevel;
}

function validateSampling(request: OaiChatRequest): void {
  const checks: [string, unknown, number, number, number][] = [
    ['top_p', request.top_p, 1, 0, 1],
    ['presence_penalty', (request as unknown as Record<string, unknown>).presence_penalty, 0, -2, 2],
    ['frequency_penalty', (request as unknown as Record<string, unknown>).frequency_penalty, 0, -2, 2],
  ];
  for (const [name, value, neutral, min, max] of checks) {
    if (value === undefined || value === neutral) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail(`${name} is unsupported`);
    fail(`${name} is unsupported`);
  }

  if (request.stop !== undefined && request.stop !== null && !(Array.isArray(request.stop) && request.stop.length === 0)) {
    fail('stop sequences are unsupported');
  }
  if (request.n !== undefined && request.n !== 1) fail('n values other than 1 are unsupported');

  const extensions: [string, unknown, unknown][] = [
    ['seed', (request as unknown as Record<string, unknown>).seed, undefined],
    ['logit_bias', (request as unknown as Record<string, unknown>).logit_bias, undefined],
    ['logprobs', (request as unknown as Record<string, unknown>).logprobs, false],
    ['top_logprobs', (request as unknown as Record<string, unknown>).top_logprobs, 0],
    ['parallel_tool_calls', (request as unknown as Record<string, unknown>).parallel_tool_calls, true],
  ];
  for (const [name, value, neutral] of extensions) {
    if (name === 'logit_bias' && isRecord(value) && Object.keys(value).length === 0) continue;
    if (value !== undefined && value !== neutral) fail(`${name} is unsupported`);
  }
}

function validateResponseFormat(value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value) || typeof value.type !== 'string') fail('response_format is invalid');
  if (value.type !== 'text') fail('response_format is unsupported by the MMSP bridge');
  if (Object.keys(value).some((key) => key !== 'type')) fail('response_format options are unsupported');
}

function append(messages: MmspMessage[], role: 'user' | 'assistant', items: MmspItem[]): void {
  if (items.length === 0) return;
  const last = messages[messages.length - 1];
  if (last?.role === role) last.content_items.push(...items);
  else messages.push({ role, content_items: items });
}

function textOfSystem(value: unknown): string {
  return contentItems(value).map((item) => {
    if (item.type !== 'text.done') fail('system and developer messages support text only');
    return String(item.text);
  }).join('');
}

function safeCloneItem(item: MmspItem): MmspItem {
  try {
    const cloned: unknown = JSON.parse(JSON.stringify(item));
    if (!isRecord(cloned) || typeof cloned.type !== 'string') fail('cached fidelity item is invalid');
    return cloned as MmspItem;
  } catch (error) {
    if (error instanceof BadRequest) throw error;
    fail('cached fidelity item is invalid');
  }
}

export function buildRequest(
  request: OaiChatRequest,
  options: { config: BridgeConfig; store: FidelityStore; sessionId?: string; scope?: string },
): BuiltRequest {
  if (!isRecord(request)) fail('request body must be an object');
  const model = typeof request.model === 'string' ? request.model.trim() : '';
  if (!model) fail('model is required');
  const nonChatKind = nonChatModelKind(model);
  if (nonChatKind) {
    fail(`模型 "${model}" 是 ${nonChatKind} 专用模型，不支持 Chat Completions 对话；请切换为 gemini-3.8-flash、gemini-4-argon 或 deepseek-v4-pro 等对话模型`);
  }
  if (!Array.isArray(request.messages) || request.messages.length === 0) fail('messages must be a non-empty array');
  if (request.max_tokens !== undefined && request.max_completion_tokens !== undefined &&
      request.max_tokens !== request.max_completion_tokens) fail('max_tokens and max_completion_tokens conflict');

  validateSampling(request);
  validateResponseFormat(request.response_format);
  if (request.reasoning_effort !== undefined && request.thinking !== undefined) fail('reasoning_effort and thinking cannot be combined');
  for (const [field, value] of Object.entries(request)) {
    if (!['model', 'messages', 'stream', 'stream_options', 'tools', 'functions', 'tool_choice', 'function_call', 'max_tokens',
      'max_completion_tokens', 'temperature', 'top_p', 'stop', 'n', 'reasoning_effort', 'thinking', 'response_format',
      'user', 'metadata', 'presence_penalty', 'frequency_penalty', 'seed', 'logit_bias', 'logprobs', 'top_logprobs',
      'parallel_tool_calls'].includes(field)) fail('request contains an unsupported field');
    if ((field === 'user' || field === 'metadata') && value !== undefined && value !== null) fail(`${field} is unsupported`);
  }
  if (request.stream !== undefined && typeof request.stream !== 'boolean') fail('stream must be a boolean');
  if (request.stream_options !== undefined && (!isRecord(request.stream_options) ||
      Object.keys(request.stream_options).some((key) => key !== 'include_usage') ||
      (request.stream_options.include_usage !== undefined && typeof request.stream_options.include_usage !== 'boolean'))) {
    fail('stream_options are unsupported');
  }
  if (isRecord(request.stream_options) && request.stream_options.include_usage === true && request.stream !== true) {
    fail('include_usage requires streaming');
  }
  const tools = readTools(request);
  const choice = readToolChoice(request);
  const toolNames = new Set((tools ?? []).map((tool) => tool.name));
  if (choice !== undefined && Array.isArray(choice) && choice.some((name) => !toolNames.has(name))) fail('tool_choice names an unknown tool');
  if (choice !== undefined && !tools && (Array.isArray(choice) || choice === 'required')) fail('tool_choice requires tools');

  const { config: settings, store, sessionId, scope } = options;
  const messages: MmspMessage[] = [];
  const systemParts: string[] = request.messages
    .filter((message) => isRecord(message) && (message.role === 'system' || message.role === 'developer'))
    .map((message) => textOfSystem(message.content));
  const systemPrompt = systemParts.filter((part) => part.length > 0).join('\n\n');
  const pendingCalls = new Map<string, string>();
  const seenCallIds = new Set<string>();
  const dropped: string[] = [];
  const optional: string[] = [];

  for (const candidate of request.messages) {
    if (!isRecord(candidate) || typeof candidate.role !== 'string') fail('message is invalid');
    const message = candidate as unknown as OaiMessage;
    const role = message.role;
    const allowedFields = role === 'assistant'
      ? new Set(['role', 'content', 'tool_calls', 'reasoning_content', 'reasoning'])
      : role === 'tool'
        ? new Set(['role', 'content', 'tool_call_id', 'name'])
        : role === 'user'
          ? new Set(['role', 'content'])
          : role === 'system' || role === 'developer'
            ? new Set(['role', 'content'])
            : new Set(['role']);
    for (const [field, value] of Object.entries(candidate)) {
      if (!allowedFields.has(field) && value !== undefined && value !== null) fail('message contains an unsupported field');
    }
    for (const field of ['refusal', 'audio', 'function_call', 'annotations']) {
      if (candidate[field] !== undefined && candidate[field] !== null) fail('message contains an unsupported field');
    }
    if (role !== 'tool' && message.name !== undefined) fail('message names are unsupported');
    if (role === 'system' || role === 'developer') continue;

    if (role === 'tool') {
      if (typeof message.tool_call_id !== 'string' || !message.tool_call_id) fail('tool result id is required');
      if (!pendingCalls.has(message.tool_call_id)) fail('tool result has no matching pending tool call');
      if (message.name !== undefined && message.name !== pendingCalls.get(message.tool_call_id)) fail('tool result name does not match its tool call');
      const items = contentItems(message.content);
      const text = items.filter((item) => item.type === 'text.done').map((item) => String(item.text)).join('');
      const images = items.filter((item) => item.type === 'image_url.done').map((item) => String(item.image_url));
      append(messages, 'user', [{
        type: 'tool_result.done', text, tool_call_id: message.tool_call_id,
        ...(images.length > 0 ? { images } : {}),
      }]);
      pendingCalls.delete(message.tool_call_id);
      continue;
    }

    if (role !== 'user' && role !== 'assistant') fail('message role is unsupported');
    if (role === 'user') {
      if (pendingCalls.size > 0) fail('tool results must follow their assistant tool calls');
      const items = contentItems(message.content);
      if (items.length === 0) fail('user message has no supported content');
      append(messages, 'user', items);
      continue;
    }

    if (pendingCalls.size > 0) fail('tool results must follow their assistant tool calls');
    const baseItems = contentItems(message.content);
    const calls = readToolCalls(message.tool_calls);
    const ids = calls.map((call) => String(call.id));
    const args = calls.map((call) => String(call.function?.arguments));
    const names = calls.map((call) => String(call.function?.name));
    if (baseItems.some((item) => item.type === 'image_url.done')) fail('assistant image output is unsupported');
    for (const id of ids) {
      if (seenCallIds.has(id)) fail('tool call id is duplicated');
      seenCallIds.add(id);
    }
    for (let index = 0; index < ids.length; index += 1) pendingCalls.set(ids[index], names[index]);

    const messageText = baseItems.filter((item) => item.type === 'text.done').map((item) => String(item.text)).join('');
    const reasoningValues = [message.reasoning_content, message.reasoning]
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    if ((message.reasoning_content !== undefined && typeof message.reasoning_content !== 'string') ||
        (message.reasoning !== undefined && typeof message.reasoning !== 'string')) fail('assistant reasoning must be text');
    if (reasoningValues.length > 1 && reasoningValues.some((value) => value !== reasoningValues[0])) {
      fail('assistant reasoning fields conflict');
    }

    let replay: MmspItem[] | null = null;
    if (baseItems.length === 0 && calls.length === 0 && !reasoningValues[0]) fail('assistant message has no supported content');
    if (settings.replayThinking && scope) {
      replay = store.exact(model, messageText, ids, args, scope, names, fidelityContextKey(messages, systemPrompt));
    }
    if (replay) {
      const replayThinking = replay.filter((item) => item.type === 'thinking.done').map((item) => String(item.thinking)).join('');
      if (reasoningValues[0] !== undefined && reasoningValues[0] !== replayThinking) replay = null;
    }
    if (replay) {
      append(messages, 'assistant', replay.map(safeCloneItem));
    } else {
      const generated: MmspItem[] = [];
      if (reasoningValues[0]) generated.push({ type: 'thinking.done', thinking: reasoningValues[0] });
      generated.push(...baseItems, ...calls.map((call) => ({
        type: 'tool_call.done',
        name: String(call.function?.name),
        arguments: String(call.function?.arguments),
        tool_call_id: String(call.id),
      })));
      append(messages, 'assistant', generated);
    }
  }

  if (pendingCalls.size > 0) fail('assistant tool calls are missing tool results');
  if (messages.length === 0 || messages.every((message) => message.content_items.length === 0)) fail('request has no translatable messages');
  if (messages[0].role !== 'user') fail('MMSP request history must begin with a user message');

  const mmspConfig: MmspConfig = {};
  const set = (key: string, value: unknown) => {
    if (value === undefined) return;
    (mmspConfig as Record<string, unknown>)[key] = value;
    optional.push(key);
  };
  if (systemPrompt) mmspConfig.system_prompt = systemPrompt;

  const maxTokens = request.max_completion_tokens ?? request.max_tokens;
  if (maxTokens !== undefined) {
    if (typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens < 1) fail('max_tokens must be a positive integer');
    // MMSP counts thinking tokens toward max_tokens, and Gemini upstreams fail with 502 on
    // max_tokens=1 connectivity probes; lift tiny probe limits so the model can finish a reply.
    const lifted = maxTokens < 512 ? 512 : maxTokens;
    set('max_tokens', settings.maxTokensCap > 0 ? Math.min(lifted, settings.maxTokensCap) : lifted);
  } else if (settings.maxTokensCap > 0) {
    set('max_tokens', settings.maxTokensCap);
  }

  if (request.temperature !== undefined) {
    if (typeof request.temperature !== 'number' || !Number.isFinite(request.temperature) || request.temperature < 0 || request.temperature > 2) {
      fail('temperature is invalid');
    }
    if (settings.temperature === 'drop') dropped.push('temperature');
    else set('temperature', request.temperature);
  }

  if (tools) set('tools', tools);
  if (choice !== undefined && (tools || choice === 'auto' || choice === 'none')) set('tool_choice', choice);

  const level = readThinkingLevel(request, settings);
  if (level !== undefined) {
    set('thinking_level', level);
    if (level !== 'none') set('thinking_summary', true);
  } else if (maxTokens !== undefined && maxTokens <= 64) {
    set('thinking_level', 'none');
  }
  if (sessionId) set('session_id', sessionId);

  return { model, messages, config: mmspConfig, dropped, optional };
}
