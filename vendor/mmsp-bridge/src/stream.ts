import { isDeepStrictEqual } from 'node:util';
import type { MmspItem } from './types';

export interface AssembledToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AssembledMedia {
  mime_type: string;
  data: string;
}

export interface OpenAiUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details: { cached_tokens: number };
  completion_tokens_details: { reasoning_tokens: number };
}

export interface OpenAiToolCallDelta {
  index: number;
  id?: string;
  type?: 'function';
  function: { name?: string; arguments: string };
}

export interface OpenAiDelta {
  content?: string;
  reasoning_content?: string;
  reasoning?: string;
  tool_calls?: OpenAiToolCallDelta[];
}

export interface OpenAiChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: { index: number; delta: OpenAiDelta; finish_reason: string | null; logprobs: null }[];
  usage?: OpenAiUsage;
}

export interface TurnResult {
  id: string;
  model: string;
  created: number;
  text: string;
  reasoning: string;
  toolCalls: AssembledToolCall[];
  finishReason: string;
  usage: OpenAiUsage;
  items: MmspItem[];
  media: AssembledMedia[];
  empty: boolean;
}

export type ReasoningField = 'reasoning_content' | 'reasoning' | 'both';

export class StreamProtocolError extends Error {
  constructor() {
    super('Invalid MMSP stream protocol');
    this.name = 'StreamProtocolError';
  }
}

export class EmptyResponseError extends Error {
  constructor() {
    super('MMSP returned no user-visible response');
    this.name = 'EmptyResponseError';
  }
}

const ALLOWED_FINISH_REASONS = new Set(['stop', 'length', 'tool_call', 'unknown']);
const MAX_STREAM_BYTES = 32 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneItem(item: MmspItem): MmspItem {
  return JSON.parse(JSON.stringify(item)) as MmspItem;
}

function validTokenCount(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function validateUsage(value: unknown): Record<string, number | null> {
  if (!isRecord(value) || !['cached_tokens', 'prompt_tokens', 'thoughts_tokens', 'response_tokens'].every((key) => key in value)) {
    throw new StreamProtocolError();
  }
  const usage: Record<string, number | null> = {};
  for (const key of ['cached_tokens', 'prompt_tokens', 'thoughts_tokens', 'response_tokens']) {
    if (!validTokenCount(value[key])) throw new StreamProtocolError();
    usage[key] = value[key];
  }
  return usage;
}

function jsonSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    throw new StreamProtocolError();
  }
}

function binaryBytes(value: unknown): Buffer | null {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string' && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return Buffer.from(value, 'base64');
  }
  if (!isRecord(value) || value.type !== 'Buffer' || !Array.isArray(value.data)) return null;
  if (value.data.some((byte) => !Number.isSafeInteger(byte) || (byte as number) < 0 || (byte as number) > 255)) return null;
  return Buffer.from(value.data as number[]);
}

export function toOpenAiUsage(usage: unknown): OpenAiUsage {
  if (!isRecord(usage)) throw new StreamProtocolError();
  const cached = typeof usage.cached_tokens === 'number' ? usage.cached_tokens : 0;
  const prompt = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0;
  const thoughts = typeof usage.thoughts_tokens === 'number' ? usage.thoughts_tokens : 0;
  const response = typeof usage.response_tokens === 'number' ? usage.response_tokens : 0;
  const input = cached + prompt;
  const output = thoughts + response;
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || !Number.isSafeInteger(input + output)) throw new StreamProtocolError();
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: thoughts },
  };
}

export function toFinishReason(reason: string | null, toolCalls: number): string {
  if (reason === 'length') return 'length';
  if (toolCalls > 0) return 'tool_calls';
  return 'stop';
}

interface OpenGroup {
  kind: string;
  fragments: string;
  name: string;
  toolCallId: string;
  fidelity?: unknown;
  fidelitySeen: boolean;
  mimeType?: string;
}

export class TurnTranslator {
  readonly id: string;
  readonly created: number;
  private text = '';
  private reasoning = '';
  private readonly toolCalls: AssembledToolCall[] = [];
  private readonly items: MmspItem[] = [];
  private readonly media: AssembledMedia[] = [];
  private finishReason: string | null = null;
  private usage: Record<string, number | null> | null = null;
  private openGroup: OpenGroup | null = null;
  private stopped = false;
  private rejectedEmpty = false;
  private cumulativeBytes = 0;
  private readonly maxBytes: number;

  constructor(
    private readonly model: string,
    private readonly reasoningField: ReasoningField,
    options: { id?: string; created?: number; maxBytes?: number } = {},
  ) {
    this.id = options.id ?? `chatcmpl-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    this.created = options.created ?? Math.floor(Date.now() / 1000);
    this.maxBytes = Math.min(MAX_STREAM_BYTES, options.maxBytes ?? MAX_STREAM_BYTES);
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1) throw new RangeError('maxBytes must be a positive integer');
  }

  private chunk(delta: OpenAiDelta, finishReason: string | null = null): OpenAiChunk {
    return {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
    };
  }

  private reasoningDelta(thinking: string): OpenAiDelta {
    if (this.reasoningField === 'reasoning') return { reasoning: thinking };
    if (this.reasoningField === 'both') return { reasoning_content: thinking, reasoning: thinking };
    return { reasoning_content: thinking };
  }

  push(event: unknown): OpenAiChunk[] {
    if (this.stopped || !isRecord(event) || event.role !== 'assistant' || !Array.isArray(event.content_items)) {
      throw new StreamProtocolError();
    }
    this.cumulativeBytes += jsonSize(event);
    if (this.cumulativeBytes > this.maxBytes) throw new StreamProtocolError();

    if (event.event_type === 'stop') return this.pushStop(event);
    if (event.event_type !== 'delta' || event.usage_metadata !== null || event.finish_reason !== null || event.content_items.length !== 1) {
      throw new StreamProtocolError();
    }

    const contentItems: unknown[] = event.content_items;
    const raw: unknown = contentItems[0];
    if (!isRecord(raw) || typeof raw.type !== 'string') throw new StreamProtocolError();
    const match = /^(text|thinking|tool_call|inline_thinking)\.(delta|done)$/.exec(raw.type);
    if (!match) throw new StreamProtocolError();
    const kind = match[1];
    const isDone = match[2] === 'done';
    if (!isDone) return this.pushFragment(raw as MmspItem, kind);
    return this.closeGroup(raw as MmspItem, kind);
  }

  private pushFragment(item: MmspItem, kind: string): OpenAiChunk[] {
    if (!this.openGroup) {
      this.openGroup = { kind, fragments: '', name: '', toolCallId: '', fidelitySeen: false };
    } else if (this.openGroup.kind !== kind) {
      throw new StreamProtocolError();
    }
    const group = this.openGroup;
    this.captureFidelity(group, item);

    if (kind === 'text') {
      if (typeof item.text !== 'string') throw new StreamProtocolError();
      group.fragments += item.text;
      this.text += item.text;
      return item.text ? [this.chunk({ content: item.text })] : [];
    }
    if (kind === 'thinking') {
      if (typeof item.thinking !== 'string') throw new StreamProtocolError();
      group.fragments += item.thinking;
      this.reasoning += item.thinking;
      return item.thinking ? [this.chunk(this.reasoningDelta(item.thinking))] : [];
    }
    if (kind === 'inline_thinking') {
      const data = binaryBytes(item.data);
      if (!data || typeof item.mime_type !== 'string') throw new StreamProtocolError();
      if (group.mimeType !== undefined && group.mimeType !== item.mime_type) throw new StreamProtocolError();
      group.mimeType = item.mime_type;
      group.fragments += data.toString('latin1');
      return [];
    }

    if (typeof item.arguments !== 'string' || typeof item.name !== 'string' || typeof item.tool_call_id !== 'string') {
      throw new StreamProtocolError();
    }
    if (!group.toolCallId) {
      if (!item.name || !item.tool_call_id) throw new StreamProtocolError();
      group.name = item.name;
      group.toolCallId = item.tool_call_id;
    } else if (item.name !== '' || item.tool_call_id !== '') {
      throw new StreamProtocolError();
    }
    group.fragments += item.arguments;
    return [];
  }

  private captureFidelity(group: OpenGroup, item: MmspItem): void {
    if (!Object.hasOwn(item, 'fidelity')) return;
    const fidelity: unknown = item.fidelity;
    if (!isRecord(fidelity) || Object.keys(fidelity).length === 0 || group.fidelitySeen) throw new StreamProtocolError();
    group.fidelity = fidelity;
    group.fidelitySeen = true;
  }

  private closeGroup(item: MmspItem, kind: string): OpenAiChunk[] {
    const group = this.openGroup;
    if (!group || group.kind !== kind) throw new StreamProtocolError();
    if (group.fidelitySeen !== Object.hasOwn(item, 'fidelity')) throw new StreamProtocolError();
    if (group.fidelitySeen && !isDeepStrictEqual(group.fidelity, item.fidelity)) throw new StreamProtocolError();

    let chunks: OpenAiChunk[] = [];
    if (kind === 'text') {
      if (typeof item.text !== 'string' || item.text !== group.fragments) throw new StreamProtocolError();
    } else if (kind === 'thinking') {
      if (typeof item.thinking !== 'string' || item.thinking !== group.fragments) throw new StreamProtocolError();
    } else if (kind === 'inline_thinking') {
      const data = binaryBytes(item.data);
      if (!data || typeof item.mime_type !== 'string' || item.mime_type !== group.mimeType ||
          data.toString('latin1') !== group.fragments) throw new StreamProtocolError();
    } else {
      if (typeof item.name !== 'string' || item.name !== group.name || typeof item.tool_call_id !== 'string' || item.tool_call_id !== group.toolCallId ||
          typeof item.arguments !== 'string' || item.arguments !== group.fragments) throw new StreamProtocolError();
      let parsed: unknown;
      try {
        parsed = JSON.parse(item.arguments);
      } catch {
        throw new StreamProtocolError();
      }
      if (!isRecord(parsed)) throw new StreamProtocolError();
      if (this.toolCalls.some((existing) => existing.id === group.toolCallId)) throw new StreamProtocolError();
      const call = { id: group.toolCallId, name: group.name, arguments: item.arguments };
      this.toolCalls.push(call);
      chunks = [this.chunk({ tool_calls: [{
        index: this.toolCalls.length - 1,
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      }] })];
    }

    this.items.push(cloneItem(item));
    this.openGroup = null;
    return chunks;
  }

  private pushStop(event: Record<string, unknown>): OpenAiChunk[] {
    const contentItems = event.content_items as unknown[];
    if (contentItems.length !== 0 || this.openGroup || typeof event.finish_reason !== 'string' ||
        !ALLOWED_FINISH_REASONS.has(event.finish_reason)) throw new StreamProtocolError();
    const usage = validateUsage(event.usage_metadata);
    if (this.text.length === 0 && this.toolCalls.length === 0) {
      this.stopped = true;
      this.rejectedEmpty = true;
      throw new EmptyResponseError();
    }
    this.finishReason = event.finish_reason;
    this.usage = usage;
    this.stopped = true;
    return [this.chunk({}, toFinishReason(this.finishReason, this.toolCalls.length))];
  }

  result(): TurnResult {
    if (this.rejectedEmpty) throw new EmptyResponseError();
    if (!this.stopped || !this.finishReason || !this.usage) throw new StreamProtocolError();
    return {
      id: this.id,
      model: this.model,
      created: this.created,
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls.map((call) => ({ ...call })),
      finishReason: toFinishReason(this.finishReason, this.toolCalls.length),
      usage: toOpenAiUsage(this.usage),
      items: this.items.map(cloneItem),
      media: this.media.map((item) => ({ ...item })),
      empty: false,
    };
  }

  usageChunk(): OpenAiChunk {
    const result = this.result();
    return {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [],
      usage: result.usage,
    };
  }

  toCompletion(): Record<string, unknown> {
    const result = this.result();
    const message: Record<string, unknown> = {
      role: 'assistant',
      content: result.text || null,
    };
    if (result.reasoning) {
      if (this.reasoningField === 'reasoning') message.reasoning = result.reasoning;
      else if (this.reasoningField === 'both') {
        message.reasoning_content = result.reasoning;
        message.reasoning = result.reasoning;
      } else message.reasoning_content = result.reasoning;
    }
    if (result.toolCalls.length > 0) {
      message.tool_calls = result.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      }));
    }
    if (result.media.length > 0) message.mmsp_media = result.media;
    return {
      id: result.id,
      object: 'chat.completion',
      created: result.created,
      model: result.model,
      choices: [{ index: 0, message, finish_reason: result.finishReason, logprobs: null }],
      usage: result.usage,
    };
  }
}
