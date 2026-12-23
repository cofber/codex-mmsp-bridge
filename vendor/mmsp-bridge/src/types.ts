// language: TypeScript, file: src/types.ts, target: Node 18+ (AiCode plugin runtime)
// Wire shapes on both sides of the bridge: OpenAI Chat Completions in, MMSP out.

export type Json = any;

/** One content part of an OpenAI message. */
export interface OaiPart {
  type: string;
  text?: string;
  image_url?: { url?: string } | string;
  input_audio?: Json;
  file?: Json;
}

/** One tool call of an OpenAI assistant message. */
export interface OaiToolCall {
  id?: string;
  type?: string;
  index?: number;
  function?: { name?: string; arguments?: string };
}

/** One message of an OpenAI chat request. */
export interface OaiMessage {
  role: string;
  content?: string | OaiPart[] | null;
  name?: string;
  tool_calls?: OaiToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
  reasoning?: string;
}

/** The body of POST /v1/chat/completions. */
export interface OaiChatRequest {
  model?: string;
  messages?: OaiMessage[];
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  tools?: Json[];
  functions?: Json[];
  tool_choice?: Json;
  function_call?: Json;
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[] | null;
  n?: number;
  reasoning_effort?: string;
  thinking?: Json;
  response_format?: { type?: string; json_schema?: Json };
  user?: string;
  metadata?: Json;
}

/** An MMSP content item, as it travels on the wire (bytes are base64 text). */
export interface MmspItem {
  type: string;
  [key: string]: Json;
}

/** An MMSP message: role is user or assistant, every item is a `.done` item. */
export interface MmspMessage {
  role: 'user' | 'assistant';
  content_items: MmspItem[];
  usage_metadata?: Json;
  finish_reason?: string | null;
  created_at?: number;
}

/** An MMSP request config; the server passes it to its own upstream client. */
export interface MmspConfig {
  max_tokens?: number;
  temperature?: number;
  tools?: { name: string; description?: string; parameters?: Json }[];
  tool_choice?: 'auto' | 'required' | 'none' | string[];
  thinking_summary?: boolean;
  thinking_level?: string;
  system_prompt?: string;
  prompt_caching?: string;
  session_id?: string;
  [key: string]: Json;
}

/** The body of POST /v1/stream on an MMSP server. */
export interface MmspRequest {
  model: string;
  messages: MmspMessage[];
  config: MmspConfig;
}

/** One event of an MMSP stream. */
export interface MmspEvent {
  role: 'assistant';
  event_type: 'delta' | 'stop';
  content_items: MmspItem[];
  usage_metadata: Json;
  finish_reason: string | null;
  created_at?: number;
}

/** What an MMSP server reports when it refuses a request or fails inside a stream. */
export class UpstreamError extends Error {
  status: number | null;
  type: string | null;
  detail: Json;

  constructor(message: string, status: number | null, type: string | null, detail: Json) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
    this.type = type;
    this.detail = detail;
  }

  /** The name of the config field the server rejected, when it named one. */
  get parameter(): string | null {
    const p = this.detail && this.detail.parameter;
    return typeof p === 'string' ? p : null;
  }
}

/** One upstream MMSP endpoint profile in multi-upstream mode. */
export interface UpstreamProfile {
  /** Stable profile id (e.g. "default", "up-2"). */
  id: string;
  /** Human-readable label shown in the settings UI. */
  name: string;
  /** The MMSP server base URL (e.g. https://go.penguin.ooo/api/v1). */
  upstream: string;
  /** Local port for this upstream's OpenAI-compatible facade. */
  port: number;
  /** Whether this upstream listener is enabled when the bridge starts. */
  enabled: boolean;
  /** Map reasoning_effort to MMSP thinking_level, or leave thinking to the model. */
  thinking: 'auto' | 'off';
  /** The field a thinking fragment is streamed in. */
  reasoningField: 'reasoning_content' | 'reasoning' | 'both';
  /** Replay the thinking items and signatures this bridge recorded for earlier turns. */
  replayThinking: boolean;
  /** Send temperature, or drop it for models that reject it. */
  temperature: 'pass' | 'drop';
  /** A cap for max_tokens; 0 leaves the request's own value alone. */
  maxTokensCap: number;
  /** Socket inactivity / total timeout in milliseconds for an upstream request. */
  timeoutMs: number;
  /** How long a model listing is reused, in milliseconds. */
  modelsCacheMs: number;
}

/** The plugin's own settings, kept in data://config.json; the key lives in host secrets. */
export interface BridgeConfig {
  /** The MMSP server base URL, ending in /v1. */
  upstream: string;
  /** The local port the OpenAI-compatible server listens on. */
  port: number;
  /** The local bind address. */
  host: string;
  /** Start the server on app start and on plugin enable. */
  autoStart: boolean;
  /** Map reasoning_effort to MMSP thinking_level, or leave thinking to the model. */
  thinking: 'auto' | 'off';
  /** The field a thinking fragment is streamed in. */
  reasoningField: 'reasoning_content' | 'reasoning' | 'both';
  /** Replay the thinking items and signatures this bridge recorded for earlier turns. */
  replayThinking: boolean;
  /** Send temperature, or drop it for models that reject it. */
  temperature: 'pass' | 'drop';
  /** A cap for max_tokens; 0 leaves the request's own value alone. */
  maxTokensCap: number;
  /** Extra headers for the upstream server. */
  extraHeaders: Record<string, string>;
  /** Socket inactivity timeout in milliseconds for an upstream request. */
  timeoutMs: number;
  /** How long a model listing is reused, in milliseconds. */
  modelsCacheMs: number;
}

export const DEFAULT_CONFIG: BridgeConfig = {
  upstream: 'https://go.penguin.ooo/api/v1',
  port: 8791,
  host: '127.0.0.1',
  autoStart: true,
  thinking: 'auto',
  reasoningField: 'reasoning_content',
  replayThinking: true,
  temperature: 'drop',
  maxTokensCap: 8192,
  extraHeaders: {},
  timeoutMs: 180000,
  modelsCacheMs: 300000,
};

export const SECRET_KEY = 'mmsp-credentials';
export const MULTI_SECRET_KEY = 'mmsp-upstreams-credentials';
