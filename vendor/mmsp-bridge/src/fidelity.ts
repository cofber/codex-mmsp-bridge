import { createHash } from 'node:crypto';
import type { MmspItem } from './types';

interface Entry {
  items: MmspItem[];
  expiresAt: number;
  bytes: number;
}

export interface FidelityStoreOptions {
  maxEntries?: number;
  maxBytes?: number;
  ttlMs?: number;
  now?: () => number;
}

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonical(record[key])]));
  }
  return value;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function fidelityContextKey(messages: unknown[], systemPrompt = ''): string {
  return digest([systemPrompt, messages]);
}

function defaultNames(items: MmspItem[]): string[] {
  return items.flatMap((item) => item.type === 'tool_call.done' && typeof item.name === 'string' ? [item.name] : []);
}

function hasReplayData(items: MmspItem[]): boolean {
  return items.some((item) => Object.hasOwn(item, 'fidelity') || item.type === 'thinking.done' || item.type === 'inline_thinking.done');
}

function cloneItems(items: MmspItem[]): MmspItem[] {
  const cloned: unknown = JSON.parse(JSON.stringify(items));
  if (!Array.isArray(cloned)) throw new TypeError('Invalid fidelity cache entry');
  return cloned as MmspItem[];
}

function entryBytes(items: MmspItem[]): number {
  return Buffer.byteLength(JSON.stringify(items), 'utf8');
}

export function turnKey(
  model: string,
  text: string,
  toolCallIds: string[],
  args: string[],
  scope = '',
  names: string[] = [],
  historyKey = '',
): string {
  return digest([scope, model, text, toolCallIds, names, args, historyKey]);
}

export class FidelityStore {
  private readonly entries = new Map<string, Entry>();
  private totalBytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: number | FidelityStoreOptions = DEFAULT_MAX_ENTRIES) {
    const parsed = typeof options === 'number' ? { maxEntries: options } : options;
    const maxEntries = parsed.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const maxBytes = parsed.maxBytes ?? DEFAULT_MAX_BYTES;
    const ttlMs = parsed.ttlMs ?? DEFAULT_TTL_MS;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
        !Number.isFinite(ttlMs) || ttlMs < 0 || (parsed.now !== undefined && typeof parsed.now !== 'function')) {
      throw new RangeError('Invalid fidelity cache limits');
    }
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.now = parsed.now ?? Date.now;
  }

  remember(
    model: string,
    text: string,
    toolCallIds: string[],
    args: string[],
    items: MmspItem[],
    scope?: string,
    names?: string[],
    historyKey?: string,
  ): void {
    if (!scope || !hasReplayData(items) || this.maxEntries === 0 || this.maxBytes === 0 || this.ttlMs === 0) return;
    const safeItems = cloneItems(items);
    const bytes = entryBytes(safeItems);
    if (bytes > this.maxBytes) return;
    const key = turnKey(model, text, toolCallIds, args, scope, names ?? defaultNames(items), historyKey);
    this.purgeExpired();
    this.remove(key);
    this.entries.set(key, { items: safeItems, expiresAt: this.now() + this.ttlMs, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.remove(oldest.value);
    }
  }

  exact(
    model: string,
    text: string,
    toolCallIds: string[],
    args: string[],
    scope?: string,
    names: string[] = [],
    historyKey?: string,
  ): MmspItem[] | null {
    if (!scope) return null;
    this.purgeExpired();
    const entry = this.entries.get(turnKey(model, text, toolCallIds, args, scope, names, historyKey));
    return entry ? cloneItems(entry.items) : null;
  }

  get size(): number {
    this.purgeExpired();
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  private purgeExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.remove(key);
    }
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.totalBytes -= entry.bytes;
  }
}

