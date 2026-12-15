// ABOUTME: The only code that talks to `imsg rpc`. Owns one long-lived child (respawned lazily after exit),
// enforces the rpc method allowlist before any byte reaches stdin, and parses wire JSON into domain types.
import { z } from 'zod';
import type { Delivery } from './delivery.js';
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
type SendResult = { ok: boolean; guid?: string };
interface CloudStatus {
  syncing: boolean;
  last_sync_at: string | null;
}
interface Wire {
  'icloud.status': { params: Record<string, never>; result: CloudStatus };
  'icloud.sync': { params: Record<string, never>; result: CloudStatus & { requested: boolean } };
  'messages.scheduled': { params: {limit: number}; result: {messages: Array<{chat_guid: string; scheduled_at: string; text: string}>} };
  'send.rich': { params: { chat_guid: string; text: string; text_formatting: unknown }; result: SendResult };
  'send.multipart': { params: { chat_guid: string; parts: Array<{text: string} | {file: string}> }; result: SendResult };
  'send.balloon': { params: { chat_guid: string; balloon_id: string; url: string; app_name: string; summary: string }; result: SendResult };
  status: { params: Record<string, never>; result: WireStatus };
  'chats.list': { params: { limit?: number }; result: { chats: Array<WireChat> } };
  'messages.history': {
    params: { chat_id: number; limit?: number; start?: string; end?: string; attachments?: boolean; include_edit_history?: boolean };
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
  methods?: Array<string>;
  supported_methods?: unknown;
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
  guid?: string;
  reply_to_guid?: string;
  thread_originator_guid?: string;
  edited_at?: string;
  unsent_at?: string;
  item_type?: number;
  group_title?: string | null;
  edit_history?: Record<string, Array<string>>;
  unsent_parts?: Array<number>;
  reactions?: Array<{ type: string; emoji: string; created_at: string; sender: string; sender_name?: string; is_from_me: boolean }>;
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

const READ_METHODS = ['status', 'icloud.status', 'chats.list', 'messages.history', 'messages.search', 'messages.scheduled'] as const satisfies ReadonlyArray<Method>;
const SEND_METHODS = ['send', 'send.rich', 'send.multipart', 'send.balloon'] as const satisfies ReadonlyArray<Method>;

export const implementedMethods: ReadonlySet<string> = new Set([...READ_METHODS, 'icloud.sync', ...SEND_METHODS]);

/** Single source: the allowlist is derived from SendConfig, never configured separately. */
export function allowedMethods(send: SendConfig): ReadonlySet<string> {
  return send.mode === 'off' ? new Set([...READ_METHODS, 'icloud.sync']) : new Set(implementedMethods);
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
  methods: ReadonlySet<string>;
  supportedMethods?: unknown;
}

export interface Imsg {
  status(): Promise<ImsgStatus>;
  canSync(): boolean;
  cloudStatus(): Promise<CloudStatus>;
  syncCloud(): Promise<CloudStatus & { requested: boolean }>;
  /** All chats, unfiltered. Callers filter through access.ts; only access.ts and the admin script call this. */
  listAllChats(): Promise<Array<Chat>>;
  /** Messages in a permitted chat, oldest first. `window` is clamped to permit.earliest here, so no caller can skip it. */
  history(permit: Permit, opts: { window: Window; limit: number; attachments?: boolean; includeEdits?: boolean }): Promise<Array<Message>>;
  /** Cross-chat search (imsg caps at 100). Only unrestricted access and an approved one-time search use it. */
  searchAll(query: string, limit: number): Promise<Array<Message>>;
  /** Throws MethodNotAllowed (before writing) when sending is off. Never retried. */
  scheduled(permit: Permit): Promise<{messages: Array<{scheduled_at: string; sender_text: string}>; possibly_truncated: boolean}>;
  send(target: SendTarget, body: { text?: string; filePath?: string; delivery?: Delivery; paths?: Array<string> }): Promise<{ guid: string | null }>;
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

type Schedule = (chat: string, text: string, delivery: Extract<Delivery, {kind: 'scheduled'}>) => Promise<void>;

// Send Later is CLI-only in 0.22. Never send using a binary that could ignore --send-at.
export function scheduleWith(bin: string): Schedule {
  return async (chat, text, delivery) => {
    const help = Bun.spawn([bin, 'send-rich', '--help'], {stdout:'pipe', stderr:'ignore', timeout: 5000});
    const usage = await new Response(help.stdout).text();
    if (await help.exited !== 0 || !usage.includes('--send-at')) throw new Error('Send Later requires imsg 0.22 or newer.');
    const args = [bin, 'send-rich', '--json', '--chat', chat, '--send-at', delivery.send_at, '--text', text];
    if (delivery.text_formatting) args.push('--format', JSON.stringify(delivery.text_formatting));
    const child = Bun.spawn(args, {stdout:'pipe', stderr:'ignore', timeout: 120_000});
    try {
      const output: unknown = await new Response(child.stdout).json();
      const result = z.object({sendAt: z.number()}).parse(output);
      if (await child.exited === 0 && Math.abs(result.sendAt * 1000 - Date.parse(delivery.send_at)) < 1) return;
    } catch {
      // No confirmed schedule. The bridge may already have accepted the request.
    }
    throw new SendUncertain('Check Send Later in Messages before trying again.');
  };
}

export function createImsg(opts: { spawn: Spawn; schedule?: Schedule; send: SendConfig; timeoutMs?: number; sendTimeoutMs?: number }): Imsg {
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
      p.reject(p.method.startsWith('send') ? new SendUncertain(`imsg exited during send (${reason})`) : new Error(`imsg ${reason}`));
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
      const limit = method.startsWith('send') ? sendTimeoutMs : timeoutMs;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(method.startsWith('send') ? new SendUncertain('imsg did not answer the send in time') : new Error(`imsg ${method} timed out`));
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

  let usable = new Set<string>();
  async function status() {
    const s = await request('status', {});
    usable = new Set((s.methods ?? []).filter(method => allowed.has(method)));
    return { version: s.version ?? 'unknown', databaseReady: s.database?.ready === true, methods: usable, supportedMethods: s.supported_methods };
  }
  const canSync = () => usable.has('icloud.status') && usable.has('icloud.sync');
  async function cloudStatus() {
    const result = await request('icloud.status', {});
    return { syncing: result.syncing, last_sync_at: result.last_sync_at };
  }
  let nextSync = 0;
  let pendingSync: ReturnType<typeof startSync> | undefined;
  async function startSync() {
    await status();
    if (!canSync()) throw new MethodNotAllowed('icloud.sync');
    const state = await cloudStatus();
    if (state.syncing || Date.now() < nextSync) return { ...state, requested: false };
    // A timeout may mean the system already started syncing.
    nextSync = Date.now() + 60_000;
    const result = await request('icloud.sync', {});
    return { syncing: result.syncing, last_sync_at: result.last_sync_at, requested: result.requested };
  }

  return {
    status,
    canSync,
    cloudStatus,
    syncCloud() {
      pendingSync ??= startSync().finally(() => { pendingSync = undefined; });
      return pendingSync;
    },
    async listAllChats() {
      const { chats } = await request('chats.list', { limit: MAX_CHATS });
      return chats.map(parseChat).filter((c): c is Chat => c !== null);
    },
    async history(permit, { window, limit, attachments = true, includeEdits = false }) {
      const start = permit.earliest && permit.earliest > window.start ? permit.earliest : window.start;
      const end = permit.latest && permit.latest < window.end ? permit.latest : window.end;
      if (start >= end) return [];
      const { messages } = await request('messages.history', {
        chat_id: permit.chat.rowId,
        limit,
        start: start.toISOString(),
        end: end.toISOString(),
        attachments,
        ...(includeEdits ? { include_edit_history: true } : {}),
      });
      return messages
        .map((m) => parseMessage(m, permit.chat.guid, includeEdits, { start, end }))
        .filter((m): m is Message => m !== null && m.chatGuid === permit.chat.guid && m.createdAt >= start && m.createdAt <= end)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },
    async searchAll(query, limit) {
      const { messages } = await request('messages.search', { query, limit: Math.min(limit, 100) });
      return messages.map((m) => parseMessage(m, null)).filter((m): m is Message => m !== null);
    },
    async scheduled(permit) {
      const {messages} = await request('messages.scheduled', {limit: 1000});
      return {possibly_truncated: messages.length >= 1000, messages: messages.filter(m => m.chat_guid === permit.chat.guid && typeof m.text === 'string' &&
        typeof m.scheduled_at === 'string' && Number.isFinite(Date.parse(m.scheduled_at)) &&
        (!permit.latest || Date.parse(m.scheduled_at) <= permit.latest.getTime()) &&
        (!permit.earliest || Date.parse(m.scheduled_at) >= permit.earliest.getTime()))
        .map(m => ({scheduled_at: m.scheduled_at, sender_text: m.text}))};
    },
    async send(target, body) {
      const delivery = body.delivery;
      if (delivery) {
        if (!allowed.has('send')) throw new MethodNotAllowed('send');
        if (target.kind !== 'chat') throw new Error('An existing chat is required.');
        const chat_guid = target.chat.guid;
        let result: SendResult;
        switch (delivery.kind) {
          case 'scheduled':
            if (opts.send.mode === 'off' || !opts.send.sendLater || !opts.schedule) throw new Error('Scheduling is unavailable.');
            await opts.schedule(chat_guid, body.text ?? '', delivery);
            return { guid: null };
          case 'rich':
            result = await request('send.rich', {chat_guid, text: body.text ?? '', text_formatting: delivery.text_formatting});
            break;
          case 'multipart': {
            const parts = delivery.parts.map(part => {
              if ('text' in part) return part;
              const file = body.paths?.[part.attachment];
              if (!file) throw new Error('Missing staged attachment.');
              return {file};
            });
            result = await request('send.multipart', {chat_guid, parts});
            break;
          }
          case 'balloon': {
            const {kind: _kind, ...balloon} = delivery;
            result = await request('send.balloon', {...balloon, chat_guid});
            break;
          }
        }
        if (result?.ok !== true) throw new SendUncertain('Unconfirmed bridge send.');
        return {guid: result.guid ?? null};
      }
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
export function spawnImsg(imsgBin: string, contactsSource = 'addressbook'): Spawn {
  return () => {
    const proc = Bun.spawn([imsgBin, 'rpc'], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', env: { ...process.env, IMSG_CONTACTS_SOURCE: contactsSource } });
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
function parseMessage(w: WireMessage, fallbackGuid: ChatGuid | null, includeEdits = false, window?: Window): Message | null {
  const createdAt = parseDate(w.created_at);
  // SAFETY: w.chat_guid (when present) is an imsg chat GUID string; fallbackGuid is already branded.
  const chatGuid = (w.chat_guid as ChatGuid | undefined) ?? fallbackGuid;
  if (typeof w.id !== 'number' || !createdAt || !chatGuid) return null;
  // SAFETY: w.id was verified to be a number above.
  const id = w.id as MessageId;
  const isFromMe = w.is_from_me === true;
  const unsentAt = parseDate(w.unsent_at) ?? undefined;
  const withdrawn = includeEdits ? w.unsent_parts : undefined;
  const edits = includeEdits && !unsentAt && w.edit_history
    ? Object.entries(w.edit_history).filter(([part]) => !withdrawn?.includes(Number(part)))
      .map(([part, versions]) => ({ part: Number(part), versions }))
    : undefined;
  const reactions = window && !unsentAt ? w.reactions?.flatMap(r => {
    const at = parseDate(r.created_at);
    if (!at || at < window.start || at > window.end) return [];
    return [{ type: r.type, emoji: r.emoji, at, isMe: r.is_from_me,
      handle: r.is_from_me || !r.sender ? null : handleFromWire(r.sender),
      name: r.is_from_me ? null : r.sender_name ?? null }];
  }) : undefined;
  const attachments: Array<AttachmentMeta> = (unsentAt ? [] : w.attachments ?? []).map((a, index) => ({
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
    senderText: unsentAt ? null : w.text ?? null,
    guid: w.guid,
    replyToGuid: w.reply_to_guid,
    threadGuid: w.thread_originator_guid,
    groupTitle: w.item_type === 2 ? w.group_title : undefined,
    editedAt: parseDate(w.edited_at) ?? undefined,
    unsentAt, edits, unsentParts: withdrawn, reactions,
    attachments,
  };
}

export const __test = { parseChat, parseMessage };
