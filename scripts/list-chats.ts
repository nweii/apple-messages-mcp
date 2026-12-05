// ABOUTME: Admin CLI (not an MCP tool): prints every chat with guid, name and participants, and marks which
// ones the current MESSAGES_ALLOWLIST resolves to. Run it on the Mac to write allowlist entries.
import { chatLabel, parseAllowlist, resolveAllowlist } from '../src/access.js';
import { createImsg, spawnImsg } from '../src/imsg.js';

const imsg = createImsg({ spawn: spawnImsg(process.env.IMSG_BIN?.trim() || 'imsg'), send: { mode: 'off' } });
try {
  const chats = await imsg.listAllChats();
  const { entries, errors } = parseAllowlist(process.env.MESSAGES_ALLOWLIST ?? '');
  const { guids, problems } = resolveAllowlist(entries, chats);
  for (const c of chats) {
    const mark = guids.has(c.guid) ? '*' : ' ';
    console.log(`${mark} ${c.guid}\t${chatLabel(c)}\t${c.participants.join(', ')}`);
  }
  for (const e of errors) console.error(`unparseable allowlist entry: ${e}`);
  for (const p of problems) console.error(`allowlist entry "${p.raw}" matches ${p.matches} chats`);
  console.error(`${chats.length} chats, ${guids.size} allowed (marked *)`);
} finally {
  imsg.close();
}
