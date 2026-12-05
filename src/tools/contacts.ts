// ABOUTME: search_contacts: name, phone or email → names and handles from the AddressBook. Read-only and
// independent of the chat allowlist (it reveals who exists, not what they said).
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { defineTool } from './define.js';
import type { Deps } from './index.js';

export function registerContactsTool(server: McpServer, deps: Deps): void {
  defineTool(
    server,
    deps,
    'search_contacts',
    {
      title: 'Search contacts',
      description: 'Look up contacts by name, phone number or email. Returns names and their phone numbers and emails.',
      inputSchema: z.object({
        query: z.string().min(1).describe('Part of a name, phone number or email.'),
        limit: z.number().int().min(1).max(50).optional().describe('Most contacts to return (default 10).'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args: { query: string; limit?: number }) => {
      const contacts = deps.contacts.search(args.query, args.limit ?? 10);
      return { data: { contacts }, audit: { count: contacts.length } };
    },
  );
}
