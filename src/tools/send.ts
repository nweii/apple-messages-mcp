// ABOUTME: send_message. Decodes and size-checks base64 attachments at the boundary, then hands one
// SendRequest to outbox.submit and renders its outcome. Policy lives entirely in outbox.ts.
import type { McpServer } from '@modelcontextprotocol/server';
import type { Caller } from 'mcp-server-kit';
import { z } from 'zod';
import { deliverySchema } from '../delivery.js';
import type { Delivery } from '../delivery.js';
import type { Outbox } from '../outbox.js';
import type { OutgoingFile } from '../types.js';
import { defineTool, ToolFailure } from './define.js';
import type { Deps } from './index.js';

export const MAX_FILES = 5;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function decodeFiles(files: Array<{ filename: string; data_base64: string }>, maxBytes: number): Array<OutgoingFile> {
  if (files.length > MAX_FILES) throw new ToolFailure(`At most ${MAX_FILES} attachments per message.`);
  const decoded = files.map((f) => {
    const clean = f.data_base64.replaceAll(/\s+/g, '');
    if (!BASE64.test(clean) || clean.length % 4 === 1) throw new ToolFailure(`${f.filename}: data_base64 is not valid base64.`);
    const bytes = Buffer.from(clean, 'base64');
    if (bytes.length === 0) throw new ToolFailure(`${f.filename}: attachment is empty.`);
    if (bytes.length > maxBytes) throw new ToolFailure(`${f.filename}: larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`);
    return { filename: f.filename, bytes: new Uint8Array(bytes), mimeType: null };
  });
  const total = decoded.reduce((sum, f) => sum + f.bytes.length, 0);
  if (total > maxBytes) throw new ToolFailure(`Attachments total more than the ${Math.round(maxBytes / 1024 / 1024)} MB limit per message.`);
  return decoded;
}

export function registerSendTool(server: McpServer, outbox: Outbox, deps: Deps, caller: Caller | undefined): void {
  defineTool(
    server,
    deps,
    'send_message',
    {
      title: 'Send a message',
      description:
        'Send an iMessage to an existing chat (guid, phone, email or "group: Name") or to a new phone number or email. ' +
        'Depending on server settings it sends at once or waits for the user to approve it: an awaiting_approval result ' +
        'holds a link to give the user. Nothing is ever retried automatically.',
      inputSchema: z.strictObject({
        delivery: deliverySchema.optional().describe('Advanced iMessage delivery via the imsg bridge. Rich and scheduled use text. Multipart uses parts and attachment indices. Balloon uses only app fields. Scheduled text is passed in local process arguments.'),
        to: z.string().min(1).describe('Chat guid, phone number, email, or "group: Name".'),
        text: z.string().optional().describe('Message text.'),
        attachments: z
          .array(z.object({ filename: z.string().min(1).max(200), data_base64: z.string().min(1) }))
          .optional()
          .describe('Files to send, base64-encoded.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args: { delivery?: Delivery; to: string; text?: string; attachments?: Array<{ filename: string; data_base64: string }> }) => {
      const files = decodeFiles(args.attachments ?? [], deps.config.attachmentMaxBytes);
      const outcome = await outbox.submit({ delivery: args.delivery, target: args.to, text: args.text ?? null, files }, caller?.clientName ?? null, deps.now());
      const audit = { attachments: files.length, outcome: outcome.kind };
      switch (outcome.kind) {
        case 'sent':
          if (args.delivery?.kind === 'scheduled') return {data: {status: 'scheduled', scheduled_at: args.delivery.send_at}, audit};
          return { data: { status: 'sent' }, audit };
        case 'draft':
          return {
            data: {
              status: 'awaiting_approval',
              approval_url: outcome.approvalUrl,
              expires_at: outcome.expiresAt.toISOString(),
              note: 'Ask the user to open this link and approve the message. It is not sent until they do.',
            },
            audit,
          };
        case 'rate_limited':
          return { data: { status: 'rate_limited', retry_after: outcome.retryAfter.toISOString() }, audit, isError: true };
        case 'uncertain':
          return {
            data: { status: 'uncertain', note: 'The message may or may not have gone out. Do not resend; ask the user to check Messages.' },
            audit,
            isError: true,
          };
        case 'failed':
          return { data: { status: 'failed', error: outcome.error }, audit, isError: true };
        case 'rejected':
          throw new ToolFailure(outcome.reason);
      }
    },
  );
}
