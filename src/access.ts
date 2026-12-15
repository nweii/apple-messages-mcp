// ABOUTME: Decides which chats are readable. Owns the resolved allowlist, the one-off grants and pending
// read requests, and the MAX_DAYS floor. It is the only module that mints a Permit.
import { createHash, randomBytes } from 'node:crypto';
import type { Caller } from 'mcp-server-kit';
import type { AccessMode, Config } from './config.js';
import type { Imsg } from './imsg.js';
import { normalizeHandle } from './handles.js';
import type { SavedGrants } from './saved-grants.js';
import type { Chat, ChatGuid, Handle, Message, Permit, SendTarget } from './types.js';

// ---- Allowlist grammar (pure) -------------------------------------------------------------------

export type AllowlistEntry =
  | { kind: 'handle'; raw: string; handle: Handle } // 1:1 chats with this handle
  | { kind: 'groupName'; raw: string; name: string } // `group: Weekend Crew`
  | { kind: 'groupMembers'; raw: string; members: Array<Handle> } // `group: +1555… & a@b.com`, exact set
  | { kind: 'guid'; raw: string; guid: ChatGuid };

const GUID_PATTERN = /^[A-Za-z]+;[+-];\S+$/;

/** One entry or chat reference. Null when it fits no form. */
export function parseEntry(raw: string): AllowlistEntry | null {
  const s = raw.trim();
  if (!s) return null;
  if (GUID_PATTERN.test(s)) {
    // SAFETY: GUID_PATTERN verifies `<service>;<+|->;<id>` before branding as ChatGuid.
    return { kind: 'guid', raw: s, guid: s as ChatGuid };
  }
  const group = /^group\s*:\s*(.+)$/i.exec(s);
  if (group) {
    const body = group[1].trim();
    if (body.includes('&')) {
      const members = body.split('&').map((m) => normalizeHandle(m));
      if (members.some((m) => m === null)) return null;
      // SAFETY: the null check above guarantees every element in `members` is a Handle.
      return { kind: 'groupMembers', raw: s, members: [...new Set(members as Array<Handle>)].sort() };
    }
    return { kind: 'groupName', raw: s, name: body };
  }
  const handle = normalizeHandle(s);
  return handle ? { kind: 'handle', raw: s, handle } : null;
}

/** Comma- or newline-separated text → entries. Unparseable entries are returned as errors, not dropped silently. */
export function parseAllowlist(text: string): { entries: Array<AllowlistEntry>; errors: Array<string> } {
  const entries: Array<AllowlistEntry> = [];
  const errors: Array<string> = [];
  for (const piece of text.split(/[,\n]/)) {
    if (!piece.trim()) continue;
    const entry = parseEntry(piece);
    if (entry) entries.push(entry);
    else errors.push(piece.trim());
  }
  return { entries, errors };
}

function sameMembers(a: ReadonlyArray<Handle>, b: ReadonlyArray<Handle>): boolean {
  if (a.length !== b.length) return false;
  const sorted = [...b].sort();
  return [...a].sort().every((h, i) => h === sorted[i]);
}

/** Every chat an entry names. A handle names all 1:1 chats with it (iMessage and SMS threads are separate chats). */
export function matchEntry(entry: AllowlistEntry, chats: ReadonlyArray<Chat>): Array<Chat> {
  switch (entry.kind) {
    case 'guid':
      return chats.filter((c) => c.guid === entry.guid);
    case 'handle':
      return chats.filter((c) => !c.isGroup && c.participants.length === 1 && c.participants[0] === entry.handle);
    case 'groupName': {
      const name = entry.name.toLowerCase();
      return chats.filter((c) => c.isGroup && c.displayName?.toLowerCase() === name);
    }
    case 'groupMembers':
      return chats.filter((c) => c.isGroup && sameMembers(c.participants, entry.members));
  }
}

export interface Resolution {
  guids: ReadonlySet<ChatGuid>;
  /** Entries matching zero chats or more than one, for the startup log. Raw entry text is the operator's own config. */
  problems: Array<{ raw: string; matches: number }>;
}

/** Entries × current chats → allowed guids. Pure; called at load and again after each refresh. */
export function resolveAllowlist(entries: ReadonlyArray<AllowlistEntry>, chats: ReadonlyArray<Chat>): Resolution {
  const guids = new Set<ChatGuid>();
  const problems: Array<{ raw: string; matches: number }> = [];
  for (const entry of entries) {
    const matches = matchEntry(entry, chats);
    for (const c of matches) guids.add(c.guid);
    if (matches.length !== 1) problems.push({ raw: entry.raw, matches: matches.length });
  }
  return { guids, problems };
}

/** sha256 of the allowlist text, logged at startup so a change is visible without logging names. */
export function allowlistHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** MAX_DAYS floor as a Date, or null for no limit. */
export function earliestAllowed(maxDays: number | null, now: Date): Date | null {
  return maxDays === null ? null : new Date(now.getTime() - maxDays * 24 * 60 * 60 * 1000);
}

// ---- Runtime decision ---------------------------------------------------------------------------

/** Standing of a chat for read and send policy. */
export type Standing = 'allowlisted' | 'granted' | 'all' | 'unreadable';
export type Reader = Pick<Caller, 'clientId' | 'clientName'>;

export type ReadVerdict =
  | { kind: 'permit'; permit: Permit }
  | { kind: 'needs_approval'; url: string; chatName: string } // ask mode, chat exists but isn't allowed
  | { kind: 'denied'; reason: string }; // allowlist mode, unknown chat, or too many open requests

/** Pure core of check(), exported for tests. */
export function decideRead(mode: AccessMode, standing: Standing): 'allowed' | 'needs_approval' | 'denied' {
  if (standing !== 'unreadable') return 'allowed';
  return mode === 'ask' ? 'needs_approval' : 'denied';
}

export interface Grant {
  id: string;
  reader: Reader;
  guid: ChatGuid;
  chatName: string;
  expiresAt: Date;
}

export interface ReadRequest {
  id: string;
  clientId: string;
  chat: Chat;
  chatName: string;
  /** Caller's self-declared client name: a label only. */
  requestedBy: string | null;
  createdAt: Date;
  expiresAt: Date;
}

export type TargetResolution = { target: SendTarget; standing: Standing } | { error: string };

export interface HistoryRequest {
  id: string; clientId: string; chatName: string; guid: ChatGuid;
  start: Date; end: Date; expires: Date; approved: boolean;
}

export interface Access {
  historyRequests(now: Date): Array<HistoryRequest>;
  decideHistory(id: string, now: Date, hours: 24 | 168 | null): boolean;
  /** Chats for list_chats: allowlisted + granted (every chat in `all` mode). */
  visibleChats(now: Date, reader?: Reader): Promise<Array<Chat>>;
  /** Look up a chat by guid or any allowlist entry form and decide. Creates/reuses a ReadRequest in ask mode. */
  check(chatRef: string, now: Date, reader?: Reader | null, window?: {start: Date; end: Date}): Promise<ReadVerdict>;
  /** Drop search hits outside readable chats or before the MAX_DAYS floor. */
  filterSearch(messages: ReadonlyArray<Message>, now: Date, reader?: Reader): Promise<{ kept: Array<Message>; dropped: number }>;
  /** Search readable history without exposing whether a term occurs in other chats. */
  search(imsg: Pick<Imsg, 'history' | 'searchAll'>, query: string, limit: number, now: Date, reader?: Reader): Promise<{ messages: Array<Message>; capped: boolean }>;
  /** For outbox.ts: resolve a send target string and report its standing. */
  resolveTarget(target: string, now: Date, reader?: Reader): Promise<TargetResolution>;

  // Approval page only. No tool imports these paths.
  pendingRequests(now: Date): Array<ReadRequest>;
  getRequest(id: string, now: Date): ReadRequest | null;
  grants(now: Date): Array<Grant>;
  /** Idempotent: a second call for the same request returns the existing grant. */
  approveRequest(requestId: string, now: Date): Grant | null;
  denyRequest(requestId: string): void;
  retireReader(old: string, next: Reader | undefined, selected: Array<string>): void;
  revokeGrant(id: string): void;
  configuredChats(): Array<Chat>;
  ownerLabels(): Map<ChatGuid, string>;
  findOwnerChats(query: string, resolveLabels?: (handles: Array<string>) => Map<string, string>): Promise<Array<Chat>>;
  /** Only the signed-in owner's forms call these. They grant reads, regardless of send mode. */
  alwaysAllowRequest(id: string, now: Date): boolean;
  allowOwnerSelection(guid: string, reader: Reader, duration?: 'temporary' | 'always'): Promise<boolean>;

  /** Re-run resolution against a fresh chat list (startup, after wake/restart). */
  refresh(): Promise<Resolution>;
}

function permitVia(standing: Exclude<Standing, 'unreadable'>): Permit['via'] {
  switch (standing) {
    case 'allowlisted':
      return 'allowlist';
    case 'granted':
      return 'grant';
    case 'all':
      return 'all';
  }
}

export function chatLabel(chat: Chat): string {
  return chat.displayName ?? (chat.participants.join(', ') || chat.guid);
}

const MAX_OPEN_REQUESTS = 20;
const REFRESH_ON_MISS_MS = 30_000;
const SEARCH_ROWS_PER_CHAT = 1000;

export function createAccess(deps: {
  config: Pick<Config, 'access' | 'allowlistText' | 'approvalHours' | 'maxDays' | 'historyApprovalDays' | 'baseUrl'>;
  listAllChats: () => Promise<Array<Chat>>;
  saved?: SavedGrants;
  now?: () => Date;
}): Access {
  const { config } = deps;
  const clock = deps.now ?? (() => new Date());
  const { entries } = parseAllowlist(config.allowlistText);
  let chats: Array<Chat> = [];
  let allowed: ReadonlySet<ChatGuid> = new Set();
  let loaded = false;
  let lastRefreshAt = 0;
  const history = new Map<string, HistoryRequest>();
  function historyRequests(now: Date) {
    for (const r of history.values()) if (r.expires <= now) history.delete(r.id);
    return [...history.values()];
  }
  const recentDays = Math.min(config.historyApprovalDays ?? Infinity, config.maxDays ?? Infinity);
  const grantMap = new Map<string, Grant>();
  const requests = new Map<string, ReadRequest>();
  const approvalMs = config.approvalHours * 60 * 60 * 1000;

  async function refresh(): Promise<Resolution> {
    chats = await deps.listAllChats();
    const resolution = resolveAllowlist(entries, chats);
    allowed = resolution.guids;
    loaded = true;
    lastRefreshAt = clock().getTime();
    return resolution;
  }

  async function ensureLoaded(): Promise<void> {
    if (!loaded) await refresh();
  }

  function activeGrant(guid: ChatGuid, now: Date, clientId?: string): Grant | undefined {
    if (!clientId) return;
    for (const g of grantMap.values()) {
      if (g.guid === guid && g.reader.clientId === clientId && g.expiresAt > now) return g;
    }
  }

  function prune(now: Date): void {
    for (const [id, grant] of grantMap) {
      if (grant.expiresAt <= now) grantMap.delete(id);
    }
    for (const [id, request] of requests) {
      if (request.expiresAt <= now) requests.delete(id);
    }
  }

  function standingOf(guid: ChatGuid, now: Date, clientId?: string, saved?: Set<ChatGuid>): Standing {
    if (allowed.has(guid)) return 'allowlisted';
    if (activeGrant(guid, now, clientId)) return 'granted';
    if (config.access === 'ask' && clientId && (saved?.has(guid) ?? deps.saved?.has(clientId, guid))) return 'granted';
    if (config.access === 'all') return 'all';
    return 'unreadable';
  }

  /** Chats a reference names, most recently active first. Refreshes once (rate limited) when nothing matches. */
  async function lookup(ref: string): Promise<Array<Chat>> {
    await ensureLoaded();
    const entry = parseEntry(ref);
    if (!entry) return [];
    let matches = matchEntry(entry, chats);
    if (matches.length === 0 && clock().getTime() - lastRefreshAt > REFRESH_ON_MISS_MS) {
      await refresh();
      matches = matchEntry(entry, chats);
    }
    return matches.sort((a, b) => (b.lastMessageAt?.getTime() ?? 0) - (a.lastMessageAt?.getTime() ?? 0));
  }

  function mint(chat: Chat, via: Permit['via'], now: Date): Permit {
    // SAFETY: access.ts is the sole Permit minter (enforced by test/structure.test.ts), called only after standing checks pass.
    return { chat, via, earliest: earliestAllowed(Number.isFinite(recentDays) ? recentDays : null, now) } as Permit;
  }

  function saveReadGrant(id: string, clientId: string, guid: ChatGuid, name: string): boolean {
    if (!deps.saved || config.access !== 'ask' || allowed.has(guid)) return false;
    deps.saved.save(id, clientId, guid, name);
    // A later revoke must also close any pending request or temporary grant for this same pair.
    for (const [key, grant] of grantMap) {
      if (grant.guid === guid && grant.reader.clientId === clientId) grantMap.delete(key);
    }
    for (const [key, request] of requests) {
      if (request.chat.guid === guid && request.clientId === clientId) requests.delete(key);
    }
    return true;
  }

  function openRequests(now: Date): Array<ReadRequest> {
    prune(now);
    return [...requests.values()];
  }

  function requestFor(chat: Chat, now: Date, reader: Reader): ReadRequest | null {
    const pending = openRequests(now);
    const existing = pending.find((r) => r.chat.guid === chat.guid && r.clientId === reader.clientId);
    if (existing) return existing;
    if (pending.length >= MAX_OPEN_REQUESTS) return null;
    const request: ReadRequest = {
      id: randomBytes(12).toString('base64url'),
      chat,
      chatName: chatLabel(chat),
      clientId: reader.clientId,
      requestedBy: reader.clientName ?? null,
      createdAt: now,
      expiresAt: new Date(now.getTime() + approvalMs),
    };
    requests.set(request.id, request);
    return request;
  }

  function grantUntilExpiry(id: string, reader: Reader, chat: Chat, now: Date): Grant {
    const grant = { id, reader, guid: chat.guid, chatName: chatLabel(chat), expiresAt: new Date(now.getTime() + approvalMs) };
    grantMap.set(id, grant);
    requests.delete(id);
    return grant;
  }

  async function filterSearch(messages: ReadonlyArray<Message>, now: Date, reader?: Reader) {
    await ensureLoaded();
    const floor = earliestAllowed(Number.isFinite(recentDays) ? recentDays : null, now);
    const saved = reader && deps.saved?.forClient(reader.clientId);
    const kept = messages.filter(
      (m) => standingOf(m.chatGuid, now, reader?.clientId, saved) !== 'unreadable' && (!floor || m.createdAt >= floor),
    );
    return { kept, dropped: messages.length - kept.length };
  }

  async function visibleChats(now: Date, reader?: Reader) {
    await ensureLoaded();
    const saved = reader && deps.saved?.forClient(reader.clientId);
    return chats.filter((c) => standingOf(c.guid, now, reader?.clientId, saved) !== 'unreadable');
  }

  return {
    visibleChats,

    historyRequests,
    decideHistory(id, now, hours) {
      const r = historyRequests(now).find(item => item.id === id);
      if (!r) return false;
      if (hours === null) history.delete(id);
      else if (!r.approved) {
        r.approved = true;
        r.expires = new Date(now.getTime() + hours * 3_600_000);
      }
      return true;
    },
    async check(chatRef, now, reader, window) {
      const [chat] = await lookup(chatRef);
      if (!chat) return { kind: 'denied', reason: 'No chat matches that reference.' };
      const standing = standingOf(chat.guid, now, reader?.clientId);
      const decision = decideRead(config.access, standing);
      if (decision === 'allowed' && standing !== 'unreadable') {
        const permit = mint(chat, permitVia(standing), now);
        const recentFloor = permit.earliest;
        if (config.historyApprovalDays && window && recentFloor && window.start < recentFloor) {
          const hardFloor = earliestAllowed(config.maxDays, now);
          if (!reader?.clientId || (hardFloor && window.start < hardFloor) || window.start >= window.end)
            {return { kind: 'denied', reason: 'Requested dates exceed the available history.' };}
          const end = new Date(Math.min(now.getTime(), window.end.getTime()));
          const existing = historyRequests(now).filter(r => r.clientId === reader.clientId && r.guid === chat.guid &&
            r.start <= window.start && (r.end >= end || r.end >= recentFloor));
          const grant = existing.find(r => r.approved);
          if (grant) return { kind: 'permit', permit: { ...permit, earliest: window.start, latest: end } };
          let r = existing[0];
          if (!r) {
            if (history.size >= 100) return {kind: 'denied', reason: 'Too many history requests.'};
            r = {id: randomBytes(18).toString('base64url'), clientId: reader.clientId, guid: chat.guid,
              chatName: chatLabel(chat), start: window.start, end, approved: false, expires: new Date(now.getTime()+15*60_000)};
            history.set(r.id,r);
          }
          return {kind:'needs_approval', chatName:r.chatName, url:config.baseUrl+'/approvals/h/'+r.id};
        }
        return { kind: 'permit', permit };
      }
      if (decision === 'denied') return { kind: 'denied', reason: 'That chat is not on the allowlist.' };
      if (!reader?.clientId) return { kind: 'denied', reason: 'An identified connection is required to request access.' };
      const request = requestFor(chat, now, reader);
      if (!request) return { kind: 'denied', reason: 'Too many read requests are waiting for approval. Try again later.' };
      return { kind: 'needs_approval', url: `${config.baseUrl}/approvals/r/${request.id}`, chatName: request.chatName };
    },

    filterSearch,

    async search(imsg, query, limit, now, reader) {
      await ensureLoaded();
      if (config.access === 'all') {
        const hits = await imsg.searchAll(query, 100);
        const { kept } = await filterSearch(hits, clock(), reader);
        return { messages: kept.slice(0, limit), capped: kept.length > limit || hits.length === 100 };
      }
      const term = query.toLowerCase();
      const matches: Array<Message> = [];
      let capped = false;
      for (const chat of await visibleChats(now, reader)) {
        const standing = standingOf(chat.guid, clock(), reader?.clientId);
        if (standing === 'unreadable') continue;
        const permit = mint(chat, permitVia(standing), now);
        const rows = await imsg.history(permit, {
          window: { start: permit.earliest ?? new Date(0), end: now },
          limit: SEARCH_ROWS_PER_CHAT + 1,
          attachments: false,
        });
        if (rows.length > SEARCH_ROWS_PER_CHAT) capped = true;
        matches.push(...rows.slice(-SEARCH_ROWS_PER_CHAT).filter((m) => m.senderText?.toLowerCase().includes(term)));
      }
      // A grant can expire or be revoked while imsg reads the later chats.
      const { kept } = await filterSearch(matches, clock(), reader);
      kept.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return { messages: kept.slice(0, limit), capped: capped || kept.length > limit };
    },

    async resolveTarget(target, now, reader) {
      const [chat] = await lookup(target);
      if (chat) return { target: { kind: 'chat', chat }, standing: standingOf(chat.guid, now, reader?.clientId) };
      const handle = normalizeHandle(target);
      if (handle) return { target: { kind: 'new', handle }, standing: 'unreadable' };
      return { error: 'Target must be an existing chat (guid or allowlist entry form) or a phone number or email.' };
    },

    pendingRequests(now) {
      return openRequests(now).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },

    getRequest(id, now) {
      const r = requests.get(id);
      return r && r.expiresAt > now ? r : null;
    },

    grants(now) {
      return [...grantMap.values()].filter((g) => g.expiresAt > now);
    },

    approveRequest(requestId, now) {
      prune(now);
      const existing = grantMap.get(requestId);
      if (existing) return existing;
      const request = requests.get(requestId);
      if (!request) return null;
      const reader = { clientId: request.clientId, clientName: request.requestedBy ?? undefined };
      // Consume the request so it cannot restore access after the grant ends.
      return grantUntilExpiry(requestId, reader, request.chat, now);
    },

    denyRequest(requestId) {
      requests.delete(requestId);
    },

    retireReader(old, next, selected) {
      for (const r of history.values()) if (r.clientId === old) history.delete(r.id);
      for (const [id, grant] of grantMap) {
        if (grant.reader.clientId !== old) continue;
        if (next && selected.includes(id)) grant.reader = next;
        else grantMap.delete(id);
      }
      for (const [id, r] of requests) if (r.clientId === old) requests.delete(id);
    },

    revokeGrant(id) {
      deps.saved?.remove(id);
      grantMap.delete(id);
      requests.delete(id);
    },

    ownerLabels() {
      return new Map(chats.map(chat => [chat.guid, chatLabel(chat)]));
    },

    configuredChats() {
      return chats.filter((chat) => allowed.has(chat.guid));
    },

    async findOwnerChats(query, resolveLabels) {
      const term = query.trim().toLowerCase();
      if (!term || !deps.saved) return [];
      await refresh();
      const digits = /^[+\d ().-]+$/.test(term) ? term.replaceAll(/\D/g, '') : '';
      const eligible = chats.filter(chat => !allowed.has(chat.guid));
      const handles = [...new Set(eligible.flatMap(chat => chat.participants))];
      const names = resolveLabels?.(handles);
      return eligible.flatMap(chat => {
        const participants = chat.participants.map(handle => names?.get(handle) ?? handle);
        const matches = chatLabel(chat).toLowerCase().includes(term) || chat.guid.toLowerCase().includes(term) ||
          participants.some(name => name.toLowerCase().includes(term)) ||
          chat.participants.some(p => p.includes(term) || (digits && p.startsWith('+') && p.includes(digits)));
        if (!matches) return [];
        const label = chatLabel(chat);
        const displayName = names?.get(label) ?? chat.displayName ?? (participants.join(', ') || chat.guid);
        return [{ ...chat, displayName }];
      }).sort((a, b) => Number(a.isGroup) - Number(b.isGroup)).slice(0, 21);
    },

    alwaysAllowRequest(id, now) {
      prune(now);
      const r = requests.get(id);
      if (r) return saveReadGrant(r.id, r.clientId, r.chat.guid, r.chatName);
      const g = grantMap.get(id);
      if (g) return saveReadGrant(g.id, g.reader.clientId, g.guid, g.chatName);
      return deps.saved?.list().some((saved) => saved.id === id) ?? false;
    },

    async allowOwnerSelection(guid, reader, duration = 'always') {
      const [chat] = await lookup(guid);
      if (!chat || chat.guid !== guid) return false;
      if (duration === 'temporary') {
        if (!deps.saved || config.access !== 'ask' || allowed.has(chat.guid)) return false;
        const now = clock();
        prune(now);
        if (deps.saved.has(reader.clientId, chat.guid) || activeGrant(chat.guid, now, reader.clientId)) return true;
        const pending = [...requests.values()].find(r => r.clientId === reader.clientId && r.chat.guid === chat.guid);
        grantUntilExpiry(pending?.id ?? randomBytes(12).toString('base64url'), reader, chat, now);
        return true;
      }
      return saveReadGrant(randomBytes(12).toString('base64url'), reader.clientId, chat.guid, chatLabel(chat));
    },

    refresh,
  };
}
