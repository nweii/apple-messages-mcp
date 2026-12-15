// ABOUTME: Registers the messages tools on each per-request McpServer. The tool set is derived from config:
// get_attachment registers only when MESSAGES_ATTACHMENTS=contents, send_message only when an Outbox exists.
import type { McpServer } from '@modelcontextprotocol/server';
import type { AuditLogger, Caller } from 'mcp-server-kit';
import type { Access } from '../access.js';
import type { UpgradeNotice } from '../upgrades.js';
import type { Config } from '../config.js';
import type { Contacts } from '../contacts.js';
import type { Imsg } from '../imsg.js';
import type { Outbox } from '../outbox.js';
import type { SearchApprovals } from '../search-approvals.js';
import type { Wake } from '../wake.js';
import { registerAttachmentTool } from './attachments.js';
import { registerContactsTool } from './contacts.js';
import { registerChatTools } from './messages.js';
import { registerFeedbackTool } from './feedback.js';
import { registerSendTool } from './send.js';

/** Everything a tool handler may touch. Built once in app.ts. Tools never see raw config.send or env. */
export interface Deps {
  upgradeNotice: () => UpgradeNotice | undefined;
  config: Pick<Config, 'attachments' | 'attachmentMaxBytes' | 'attachmentsRoot' | 'historyApprovalDays' | 'approvalBaseUrl' | 'access' | 'feedback' | 'send'>;
  /** Chat history needs a Permit. Access and the single-search approval store mediate search results. */
  imsg: Pick<Imsg, 'history' | 'searchAll' | 'scheduled' | 'status' | 'canSync' | 'cloudStatus' | 'syncCloud'>;
  access: Access;
  searches: SearchApprovals | null;
  outbox: Outbox | null;
  contacts: Contacts;
  resolveLabels: (labels: Array<string>) => Map<string, string>;
  wake: Pick<Wake, 'note'>;
  audit: Pick<AuditLogger, 'logToolCall' | 'logFeedback'>;
  now: () => Date;
  tempRoot: string;
}

export function registerMessagesTools(deps: Deps) {
  return (server: McpServer, caller: Caller | undefined): void => {
    registerChatTools(server, deps, caller);
    if (deps.config.attachments === 'contents') registerAttachmentTool(server, deps, caller);
    registerContactsTool(server, deps);
    if (deps.config.feedback === 'on') registerFeedbackTool(server, deps);
    if (deps.outbox) registerSendTool(server, deps.outbox, deps, caller);
  };
}
