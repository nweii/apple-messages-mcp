# Agent guidance: apple-messages-mcp

A remote MCP server that reads iMessage history on a Mac through `imsg rpc` and can send with approval. It handles private messages, so the access rules below are the point of the code, not decoration.

## Where things live

- `docs/design/architecture.md` is the contract: module ownership, tool shapes, settings and the required tests. Change it in the same PR as any behavior it describes.
- `src/imsg.ts` is the only code that writes to the imsg child. Its method allowlist is derived from `MESSAGES_SEND`; read-state and mutation methods (`read`, `tapback`, `message.*`, `chats.create`, …) must stay unnameable.
- `src/access.ts` is the only module that constructs a `Permit`, and `imsg.history` takes one. `test/structure.test.ts` fails if a `Permit` is built anywhere else.
- `src/outbox.ts` owns drafts, the hourly cap and the send-mode table (`decideDelivery`). `src/approvals.ts` holds no state beyond sign-in sessions.
- `src/tools/define.ts` is the one place tool results and audit records are built. Audit records carry named fields only; message text, queries and attachment bytes never reach the log.
- Server plumbing (OAuth, `/mcp`, `/health`, shutdown) comes from `mcp-server-kit`, pinned to a release tag in `package.json`. Where the kit falls short, record the workaround in `docs/design/kit-workarounds.md`.

## Rules

- Tests use the fake imsg in `test/fake-imsg.ts` and fixture databases. Never point a test at the real `~/Library/Messages/chat.db` or AddressBook.
- Never run the server with sending on against the real imsg during development. A live check uses `MESSAGES_SEND=off`.
- Message text goes in `sender_text` fields only, never in prose the server writes.
- Keep host names, tailnet names and personal paths out of the repo; examples use `example.com`.
- Files start with a short `// ABOUTME:` comment.
- Lint is Oxlint with Cloudflare's preset plus three vendored anti-slop rules (`oxlint.config.ts`, `tools/oxlint/anti-slop/UPSTREAM.md`). Keep a reason beside every rule the config turns off, and put a `SAFETY:` comment beside every source type assertion.

## Commands

```bash
bun test
bun run typecheck
bun run lint
bun run list-chats   # every chat guid, marking the allowlisted ones (reads the real database)
```

## Install policy

`bunfig.toml` holds the install gate: a 3-day minimum release age, exact versions and a frozen lockfile. Don't remove it. For an urgent security patch inside the window, add the package to `minimumReleaseAgeExcludes`, install, and revert the exclude in the same diff.

`bun install --no-frozen-lockfile` didn't write a first `bun.lock` here (bun 1.4.4); removing the `frozenLockfile` line for one install did. Restore it right after.
