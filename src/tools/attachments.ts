// ABOUTME: get_attachment. Re-reads the owning message through access.check + imsg.history (a one-second
// window at the ref's timestamp), so attachments get the same chat and MAX_DAYS checks as their message.
import type { McpServer } from '@modelcontextprotocol/server';
import type { Caller } from 'mcp-server-kit';
import { z } from 'zod';
import { parseAttachmentRef } from '../attachment-ref.js';
import { loadAttachment } from '../attachments.js';
import { defineTool, ToolFailure } from './define.js';
import type { Deps } from './index.js';

const NOTES = {
  over_size_cap: 'The attachment is larger than this server returns (MESSAGES_ATTACHMENT_MAX_MB).',
  mode_metadata: 'This server returns attachment metadata only.',
  missing: 'The file is not on this Mac (it may still be in iCloud).',
  unsupported_type: 'This file type can only be described, not returned.',
  conversion_failed: 'The file could not be converted for display.',
} as const;

export function registerAttachmentTool(server: McpServer, deps: Deps, caller: Caller | undefined): void {
  defineTool(
    server,
    deps,
    'get_attachment',
    {
      title: 'Get an attachment',
      description:
        'Fetch one attachment by the attachment_id from read_chat. Images come back as images (HEIC converted to JPEG), ' +
        'videos as a poster frame, voice memos as audio, PDFs as an embedded file, and text files as sender_text. ' +
        'Large or unsupported files return metadata with a note.',
      inputSchema: z.object({
        attachment_id: z.string().min(1).describe('attachment_id from a read_chat message.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args: { attachment_id: string }) => {
      const ref = parseAttachmentRef(args.attachment_id);
      if (!ref) throw new ToolFailure('Unknown attachment_id.');
      const now = deps.now();
      const verdict = await deps.access.check(ref.chatGuid, now, caller, { start: new Date(ref.createdAtMs), end: new Date(ref.createdAtMs + 1) });
      if (verdict.kind === 'denied') throw new ToolFailure(verdict.reason);
      if (verdict.kind === 'needs_approval') {
        return { data: { approval_required: { url: verdict.url, chat_name: verdict.chatName } }, audit: { outcome: 'approval_requested' } };
      }
      const at = ref.createdAtMs;
      const messages = await deps.imsg.history(verdict.permit, {
        window: { start: new Date(at - 1000), end: new Date(at + 1000) },
        limit: 50,
      });
      const meta = messages.find((m) => m.id === ref.messageId)?.attachments[ref.index];
      if (!meta || meta.ref !== args.attachment_id) {
        throw new ToolFailure('Attachment not found (the message may be older than this server allows, or deleted).');
      }
      const result = await loadAttachment(meta, {
        mode: 'contents',
        maxBytes: deps.config.attachmentMaxBytes,
        attachmentsRoot: deps.config.attachmentsRoot,
        tempRoot: deps.tempRoot,
      });
      const base = {
        attachment_id: meta.ref,
        message_id: ref.messageId,
        chat_guid: ref.chatGuid,
        filename: meta.filename,
        mime_type: meta.mimeType,
        bytes: meta.bytes,
      };
      const audit = { chat_guid: ref.chatGuid, count: 1 };
      if (result.kind === 'metadata_only') {
        return { data: { attachment: base, returned: false, note: NOTES[result.reason] }, audit: { ...audit, outcome: result.reason } };
      }
      if (result.content.type === 'text') {
        // File text is sender-written, so it goes in sender_text like message text, not in a bare block.
        return { data: { attachment: base, returned: true, sender_text: result.content.text }, audit };
      }
      return {
        data: { attachment: base, returned: true, ...(result.note ? { note: result.note } : {}) },
        content: [result.content],
        audit,
      };
    },
  );
}
