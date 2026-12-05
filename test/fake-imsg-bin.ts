// ABOUTME: Runs the in-memory fake imsg as a stdio process, so the server can be started locally against
// canned chats with IMSG_BIN pointing at a wrapper that runs `bun test/fake-imsg-bin.ts`. Never reads chat.db.
import { fakeImsg } from './fake-imsg.ts';

const io = fakeImsg({ attachmentDir: process.env.FAKE_ATTACHMENTS_DIR }).spawn();
io.onLine((line) => process.stdout.write(line + '\n'));
let buffer = '';
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) io.write(line);
  }
}
