// ABOUTME: Saves user-requested product feedback to this Messages instance's private feedback log.
import type { McpServer } from '@modelcontextprotocol/server';
import type { FeedbackLog } from 'mcp-server-kit';
import { z } from 'zod';
import { defineTool, ToolFailure } from './define.js';
import type { Deps } from './index.js';

export function registerFeedbackTool(server: McpServer, deps: Deps): void {
  const field = z.string().trim().min(1).max(1000);
  defineTool(server, deps, 'report_feedback', {
    title: 'Report Messages feedback',
    description: 'When the user asks or agrees, save a product issue or suggestion for the owner of this Messages server. Describe tool behavior. Omit chat contents, contact details and transcripts.',
    inputSchema: z.object({
      goal: field.describe('What was the user trying to accomplish?'),
      attempted: field.describe('Which action or workaround did you try?'),
      stuck_on: field.describe('What failed, was confusing, or took extra effort?'),
      suggested_tool: field.optional().describe('Optional improvement to a tool or its result.'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (report: FeedbackLog) => {
    if (!deps.audit.logFeedback(report)) throw new ToolFailure('Feedback was not saved. Ask the server owner to check the feedback log settings and write permissions.');
    return { data: { saved: true } };
  });
}
