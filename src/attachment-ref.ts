// ABOUTME: Encodes and decodes the opaque attachment ids handed to agents. A ref names the chat guid, message
// id, message time and attachment index, so get_attachment can re-read the message through a normal Permit.
import type { AttachmentRef, ChatGuid, MessageId } from './types.js';

export interface AttachmentRefParts {
  chatGuid: ChatGuid;
  messageId: MessageId;
  createdAtMs: number;
  index: number;
}

export function encodeAttachmentRef(parts: AttachmentRefParts): AttachmentRef {
  const raw = [parts.chatGuid, parts.messageId, parts.createdAtMs, parts.index].join('\n');
  return Buffer.from(raw, 'utf-8').toString('base64url') as AttachmentRef;
}

/** Null for anything malformed. A well-formed ref is still untrusted: callers re-check access and re-read. */
export function parseAttachmentRef(ref: string): AttachmentRefParts | null {
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(ref)) return null;
  const fields = Buffer.from(ref, 'base64url').toString('utf-8').split('\n');
  if (fields.length !== 4) return null;
  const [guid, id, ms, index] = fields as [string, string, string, string];
  if (!guid || !/^\d+$/.test(id) || !/^-?\d+$/.test(ms) || !/^\d+$/.test(index)) return null;
  return {
    chatGuid: guid as ChatGuid,
    messageId: Number(id) as MessageId,
    createdAtMs: Number(ms),
    index: Number(index),
  };
}
