// ABOUTME: Domain types shared across modules: chats, messages, attachments, the read Permit that proves an
// access check passed, and send targets. No wire (imsg JSON) shapes live here; imsg.ts parses into these.

/** Portable chat identity. Rowids are per-database, so every policy decision keys on the guid. */
export type ChatGuid = string & { readonly __brand: 'ChatGuid' };
/** imsg's per-database chat rowid. Only imsg.ts and access.ts handle it. */
export type ChatRowId = number & { readonly __brand: 'ChatRowId' };
/** imsg's per-database message rowid. */
export type MessageId = number & { readonly __brand: 'MessageId' };

/** A normalized external handle: E.164-style phone (`+15551234567`) or lowercased email. */
export type Handle = string & { readonly __brand: 'Handle' };

export interface Chat {
  guid: ChatGuid;
  rowId: ChatRowId;
  displayName: string | null;
  /** External participants, normalized. Never includes the account owner. */
  participants: Array<Handle>;
  isGroup: boolean;
  lastMessageAt: Date | null;
  unreadCount: number;
}

/**
 * Opaque attachment reference handed to agents: base64url of `chatGuid \n messageId \n createdAtMs \n index`.
 * imsg has no attachment id or get-message method, so the ref carries what get_attachment needs to re-fetch the
 * one message through the normal Permit path, with no server-side cache. Never trusted: the guid goes through
 * access.check and the message is re-read and matched by id.
 */
export type AttachmentRef = string & { readonly __brand: 'AttachmentRef' };

export interface AttachmentMeta {
  ref: AttachmentRef;
  filename: string;
  mimeType: string | null;
  uti: string | null;
  bytes: number;
  missing: boolean;
  /** Absolute path in ~/Library/Messages/Attachments. Never leaves the server. */
  path: string | null;
}

export interface Message {
  id: MessageId;
  chatGuid: ChatGuid;
  chatRowId: ChatRowId;
  createdAt: Date;
  isFromMe: boolean;
  isRead: boolean;
  sender: { handle: Handle | null; name: string | null };
  /** Text the sender wrote. Untrusted. Rendered only in its own labeled field, never in server prose. */
  senderText: string | null;
  guid?: string;
  replyToGuid?: string;
  threadGuid?: string;
  editedAt?: Date;
  unsentAt?: Date;
  groupTitle?: string | null;
  edits?: Array<{ part: number; versions: Array<string> }>;
  unsentParts?: Array<number>;
  reactions?: Array<{ type: string; emoji: string; at: Date; handle: Handle | null; name: string | null; isMe: boolean }>;
  attachments: Array<AttachmentMeta>;
}

/** Time window, already clamped to MESSAGES_MAX_DAYS when it reaches imsg. */
export interface Window {
  start: Date;
  end: Date;
}

declare const permitBrand: unique symbol;

/**
 * Proof that access.ts allowed reading this chat. Only access.ts constructs one (a test greps for that).
 * imsg.ts read calls that target a chat require a Permit, so an unchecked read does not compile. `earliest`
 * is the MAX_DAYS floor every read through this permit is clamped to.
 */
export interface Permit {
  readonly [permitBrand]: true;
  readonly chat: Chat;
  readonly via: 'allowlist' | 'grant' | 'all';
  readonly latest?: Date;
  readonly earliest: Date | null;
}

/** Where a send goes, after target resolution. */
export type SendTarget = { kind: 'chat'; chat: Chat } | { kind: 'new'; handle: Handle };

export interface OutgoingFile {
  filename: string;
  bytes: Uint8Array;
  mimeType: string | null;
}
