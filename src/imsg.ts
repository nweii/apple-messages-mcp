// ABOUTME: The only code that talks to `imsg rpc`. Owns one long-lived child (respawned lazily after exit),
// enforces the rpc method allowlist before any byte reaches stdin, and parses wire JSON into domain types.
import type { SendConfig } from './config.js';
import { encodeAttachmentRef } from './attachment-ref.js';
import { handleFromWire } from './handles.js';
import type {
  AttachmentMeta,
  Chat,
  ChatGuid,
  ChatRowId,
  Message,
  MessageId,
  Permit,
  SendTarget,
  Window,
} from './types.js';

// ---- Wire contract (private to this file) -------------------------------------------------------

/**
 * Every rpc method this server can name. `read`, `tapback`, `message.*`, `chats.create`, `poll.*` are absent,
 * so calling them does not compile. `send` is in the type but only in the runtime allowlist when sending is
 * on; the runtime check is what the tests exercise.
 */
interface Wire {
  status: { params: Record<string, never>; result: WireStatus };
  'chats.list': { params: { limit?: number }; result: { chats: Array<WireChat> } };
  'messages.history': {
    params: { chat_id: number; limit?: number; start?: string; end?: string; attachments?: boolean };
    result: { messages: Array<WireMessage> };
  };
  'messages.search': { params: { query: string; match?: 'contains' | 'exact'; limit?: number }; result: { messages: Array<WireMessage> } };
  send: {
    params: { chat_guid?: string; to?: string; text?: string; file?: string };
    result: { ok: boolean; id?: number; guid?: string };
  };
}
type Method = keyof Wire;

interface WireStatus {
  version?: string;
  database?: { ready?: boolean; error?: string };
}
interface WireChat {
  id?: number;
  name?: string;
  display_name?: string;
  contact_name?: string;
  identifier?: string;
  guid?: string;
  last_message_at?: string;
  is_group?: boolean;
  participants?: Array<string>;
  unread_count?: number;
}
interface WireAttachment {
  filename?: string;
  transfer_name?: string;
  uti?: string;
  mime_type?: string;
  total_bytes?: number;
  missing?: boolean;
  original_path?: string;
}
interface WireMessage {
  id?: number;
  chat_id?: number;
  chat_guid?: string;
  sender?: string;
  sender_name?: string;
  is_from_me?: boolean;
  is_read?: boolean;
  text?: string;
  created_at?: string;
  attachments?: Array<WireAttachment>;
}

const READ_METHODS = ['status', 'chats.list', 'messages.history', 'messages.search'] as const satisfies ReadonlyArray<Method>;
const SEND_METHODS = ['send'] as const satisfies ReadonlyArray<Method>;

/** Single source: the allowlist is derived from SendConfig, never configured separately. */
export function allowedMethods(send: SendConfig): ReadonlySet<string> {
  return new Set<string>(send.mode === 'off' ? READ_METHODS : [...READ_METHODS, ...SEND_METHODS]);
}

// ---- Errors (public: callers branch on these) ---------------------------------------------------

export class MethodNotAllowed extends Error {
  constructor(method: string) {
    super(`imsg method "${method}" is not allowed by this server's configuration`);
  }
}
/** -32002: the Messages database is unavailable (Full Disk Access missing, path moved). Retryable. */
export class ImsgUnavailable extends Error {}
/** -32001, a timeout, or the child exiting mid-send: the send may have gone out. Never retried. */
export class SendUncertain extends Error {}
/** Any other rpc error, with imsg's code. */
export class ImsgError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

// ---- Process seam (injected in tests) -----------------------------------------------------------

export interface ChildIO {
  write(line: string): void;
  /** Called once per stdout line. */
  onLine(cb: (line: string) => void): void;
  onExit(cb: (code: number | null) => void): void;
  close(): void;
}
export type Spawn = () => ChildIO;

// ---- Public surface -----------------------------------------------------------------------------

export interface ImsgStatus {
  version: string;
  databaseReady: boolean;
}

export interface Imsg {
  status(): Promise<ImsgStatus>;
  /** All chats, unfiltered. Callers filter through access.ts; only access.ts and the admin script call this. */
  listAllChats(): Promise<Array<Chat>>;
  /** Messages in a permitted chat, oldest first. `window` is clamped to permit.earliest here, so no caller can skip it. */
  history(permit: Permit, opts: { window: Window; limit: number; attachments?: boolean }): Promise<Array<Message>>;
  /** Cross-chat search (imsg caps at 100). Only unrestricted access and an approved one-time search use it. */
  searchAll(query: string, limit: number): Promise<Array<Message>>;
  /** Throws MethodNotAllowed (before writing) when sending is off. Never retried. */
  send(target: SendTarget, body: { text?: string; filePath?: string }): Promise<{ guid: string | null }>;
  /** Kill the child; the next call spawns a fresh one (after wake, or after -32004 poisons the mutation lane). */
  restart(): void;
  close(): void;
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_CHATS = 10_000;

export function createImsg(opts: { spawn: Spawn; send: SendConfig; timeoutMs?: number; sendTimeoutMs?: number }): Imsg {
  const allowed = allowedMethods(opts.send);
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const sendTimeoutMs = opts.sendTimeoutMs ?? 120_000;
  let child: ChildIO | null = null;
  let nextId = 1;
  const pending = new Map<number, Pending>();

  function failAll(reason: string): void {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(p.method === 'send' ? new SendUncertain(`imsg exited during send (${reason})`) : new Error(`imsg ${reason}`));
    }
  }

  function ensureChild(): ChildIO {
    if (child) return child;
    const c = opts.spawn();
    child = c;
    c.onLine((line) => handleLine(line));
    c.onExit((code) => {
      if (child === c) child = null;
      failAll(`exited with code ${code ?? 'null'}`);
    });
    return c;
  }

  function handleLine(line: string): void {
    let msg: { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    try {
      // SAFETY: JSON-RPC lines from imsg are parsed as optional fields and validated below before use.
      msg = JSON.parse(line) as { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    } catch {
      return; // stdout is JSON-only by contract; ignore anything else rather than crash
    }
    if (typeof msg.id !== 'number') return; // notifications and null-id protocol errors
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) {
      const code = msg.error.code ?? 0;
      const text = msg.error.message ?? 'imsg error';
      if (code === -32_002) p.reject(new ImsgUnavailable(text));
      else if (code === -32_001) p.reject(new SendUncertain(text));
      else {
        if (code === -32_004) restart();
        p.reject(new ImsgError(code, text));
      }
      return;
    }
    p.resolve(msg.result);
  }

  function request<M extends Method>(method: M, params: Wire[M]['params']): Promise<Wire[M]['result']> {
    if (!allowed.has(method)) return Promise.reject(new MethodNotAllowed(method));
    const c = ensureChild();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const limit = method === 'send' ? sendTimeoutMs : timeoutMs;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(method === 'send' ? new SendUncertain('imsg did not answer the send in time') : new Error(`imsg ${method} timed out`));
      }, limit);
      // SAFETY: handleLine resolves each pending id with the matching JSON-RPC result for Wire[M]['result'].
      pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      c.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function restart(): void {
    const c = child;
    child = null;
    failAll('restarted');
    c?.close();
  }

  return {
    async status() {
      const s = await request('status', {});
      return { version: s.version ?? 'unknown', databaseReady: s.database?.ready === true };
    },
    async listAllChats() {
      const { chats } = await request('chats.list', { limit: MAX_CHATS });
      return chats.map(parseChat).filter((c): c is Chat => c !== null);
    },
    async history(permit, { window, limit, attachments = true }) {
      const start = permit.earliest && permit.earliest > window.start ? permit.earliest : window.start;
      const end = permit.latest && permit.latest < window.end ? permit.latest : window.end;
      if (start >= end) return [];
      const { messages } = await request('messages.history', {
        chat_id: permit.chat.rowId,
        limit,
        start: start.toISOString(),
        end: end.toISOString(),
        attachments,
      });
      return messages
        .map((m) => parseMessage(m, permit.chat.guid))
        .filter((m): m is Message => m !== null && m.chatGuid === permit.chat.guid && m.createdAt >= start && m.createdAt <= end)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },
    async searchAll(query, limit) {
      const { messages } = await request('messages.search', { query, limit: Math.min(limit, 100) });
      return messages.map((m) => parseMessage(m, null)).filter((m): m is Message => m !== null);
    },
    async send(target, body) {
      const params: Wire['send']['params'] = target.kind === 'chat' ? { chat_guid: target.chat.guid } : { to: target.handle };
      if (body.text !== undefined) params.text = body.text;
      if (body.filePath !== undefined) params.file = body.filePath;
      const res = await request('send', params);
      return { guid: res.guid ?? null };
    },
    restart,
    close() {
      const c = child;
      child = null;
      failAll('closed');
      c?.close();
    },
  };
}

/** Default spawn: Bun.spawn([imsgBin, 'rpc']) with line-buffered stdout. Diagnostics on stderr pass through. */
export function spawnImsg(imsgBin: string): Spawn {
  return () => {
    const proc = Bun.spawn([imsgBin, 'rpc'], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
    const lineHandlers: Array<(line: string) => void> = [];
    const exitHandlers: Array<(code: number | null) => void> = [];
    (async () => {
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of proc.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line) for (const h of lineHandlers) h(line);
        }
      }
    })().catch(() => {});
    void proc.exited.then((code) => {
      for (const h of exitHandlers) h(code);
    });
    return {
      write(line) {
        void proc.stdin.write(line);
        void proc.stdin.flush();
      },
      onLine(cb) {
        lineHandlers.push(cb);
      },
      onExit(cb) {
        exitHandlers.push(cb);
      },
      close() {
        try {
          void proc.stdin.end();
        } catch {
          // already closed
        }
        setTimeout(() => proc.kill(), 5000).unref();
      },
    };
  };
}

// ---- Parsers ------------------------------------------------------------------------------------

function parseDate(s: string | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseChat(w: WireChat): Chat | null {
  if (typeof w.id !== 'number' || !w.guid) return null;
  const displayName = w.display_name?.trim() || w.contact_name?.trim() || null;
  return {
    // SAFETY: w.guid was verified non-empty above.
    guid: w.guid as ChatGuid,
    // SAFETY: w.id was verified to be a number above.
    rowId: w.id as ChatRowId,
    displayName,
    participants: (w.participants ?? []).map(handleFromWire),
    isGroup: w.is_group === true,
    lastMessageAt: parseDate(w.last_message_at),
    unreadCount: w.unread_count ?? 0,
  };
}

/** `fallbackGuid` covers history results, where the chat is known from the permit. */
function parseMessage(w: WireMessage, fallbackGuid: ChatGuid | null): Message | null {
  const createdAt = parseDate(w.created_at);
  // SAFETY: w.chat_guid (when present) is an imsg chat GUID string; fallbackGuid is already branded.
  const chatGuid = (w.chat_guid as ChatGuid | undefined) ?? fallbackGuid;
  if (typeof w.id !== 'number' || !createdAt || !chatGuid) return null;
  // SAFETY: w.id was verified to be a number above.
  const id = w.id as MessageId;
  const isFromMe = w.is_from_me === true;
  const attachments: Array<AttachmentMeta> = (w.attachments ?? []).map((a, index) => ({
    ref: encodeAttachmentRef({ chatGuid, messageId: id, createdAtMs: createdAt.getTime(), index }),
    filename: a.transfer_name || a.filename?.split('/').pop() || `attachment-${index}`,
    mimeType: a.mime_type || null,
    uti: a.uti || null,
    bytes: a.total_bytes ?? 0,
    missing: a.missing === true,
    path: a.original_path || null,
  }));
  return {
    id,
    chatGuid,
    // SAFETY: chat_id defaults to 0 when omitted by search results and is only used as a numeric rowid.
    chatRowId: (w.chat_id ?? 0) as ChatRowId,
    createdAt,
    isFromMe,
    isRead: isFromMe || w.is_read !== false,
    sender: isFromMe
      ? { handle: null, name: null }
      : { handle: w.sender ? handleFromWire(w.sender) : null, name: w.sender_name?.trim() || null },
    senderText: w.text ?? null,
    attachments,
  };
}

export const __test = { parseChat, parseMessage };
