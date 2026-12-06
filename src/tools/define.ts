// ABOUTME: defineTool, the one place tool results are built. It wraps each handler, turns known failures into
// clear isError results, appends the post-wake note, and writes an audit record from named fields only.
import type { McpServer } from '@modelcontextprotocol/server';
import type { AuditLogger } from 'mcp-server-kit';
import { ContactsUnreadable } from '../contacts.js';
import { AttachmentOutsideRoot, AttachmentsUnreadable } from '../attachments.js';
import type { AttachmentContent } from '../attachments.js';
import { ImsgUnavailable } from '../imsg.js';
import type { Wake } from '../wake.js';

/** Fields the audit log may record. Never message text, never raw arguments. */
export interface AuditFields {
  chat_guid?: string;
  count?: number;
  filtered?: number;
  mode?: string;
  outcome?: string;
  recipients?: Array<string>;
  attachments?: number;
}

export interface ToolOutput {
  data: Record<string, unknown>;
  audit?: AuditFields;
  /** Blocks placed before the JSON block (an image, audio clip or PDF). */
  content?: Array<AttachmentContent>;
  isError?: boolean;
}

/** A failure the agent can act on; its message is shown as-is. */
export class ToolFailure extends Error {}

interface CallToolResult {
  content: Array<AttachmentContent>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function failureText(err: unknown): string {
  if (err instanceof ImsgUnavailable) {
    return `The Messages database is unavailable (${err.message}). Grant Full Disk Access to the server binary for ~/Library/Messages.`;
  }
  if (err instanceof ToolFailure || err instanceof AttachmentsUnreadable || err instanceof ContactsUnreadable || err instanceof AttachmentOutsideRoot) {
    return err.message;
  }
  return `Internal error: ${err instanceof Error ? err.message : String(err)}`;
}

export interface DefineDeps {
  wake: Pick<Wake, 'note'>;
  audit: Pick<AuditLogger, 'logToolCall'>;
  now: () => Date;
}

// The SDK's registerTool is heavily generic; the def stays loosely typed here, as the kit's registerLogged does.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolDef = any;

export function defineTool<Args>(
  server: McpServer,
  deps: DefineDeps,
  name: string,
  def: ToolDef,
  handler: (args: Args) => Promise<ToolOutput>,
): void {
  // SAFETY: MCP SDK's registerTool is generic over Zod input schemas; each caller pairs its own schema with Args.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server.registerTool as any)(name, def, async (args: Args): Promise<CallToolResult> => {
    const started = Date.now();
    let out: ToolOutput;
    try {
      out = await handler(args);
    } catch (error) {
      const text = failureText(error);
      deps.audit.logToolCall({ tool: name, args: {}, ok: false, duration_ms: Date.now() - started, error: text });
      return { content: [{ type: 'text', text }], isError: true };
    }
    const note = deps.wake.note(deps.now());
    const data = note ? { ...out.data, notice: note } : out.data;
    deps.audit.logToolCall({
      tool: name,
      args: out.audit ?? {},
      ok: !out.isError,
      duration_ms: Date.now() - started,
      ...(out.isError ? { error: String(out.data.error ?? 'error') } : {}),
    });
    return {
      content: [...(out.content ?? []), { type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
      ...(out.isError ? { isError: true } : {}),
    };
  });
}
