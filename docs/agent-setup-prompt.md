# Set up apple-messages-mcp with an agent

Copy the prompt below into a coding agent (such as Claude Code or Codex) running on your Mac. Enter passwords and approve macOS permissions yourself rather than pasting secrets into the chat.

```text
Help me set up apple-messages-mcp on this Mac by following README.md, docs/remote-access.md, and docs/background-service.md.

1. Ask which setup I want before changing files:
   - Local-only on this Mac, or one of the remote paths in docs/remote-access.md (Tailscale Serve, Cloudflare Tunnel + Access, Cloudflare Tunnel + Tailscale Serve, or MacRemote + Tailscale Serve).
   - Foreground (`bun run start`) or background LaunchAgent (`docs/background-service.md`).
   - Default read-only (`MESSAGES_SEND=off`), or whether I want sending enabled later.
2. Check prerequisites: confirm macOS, Bun (`bun --version`, 1.3.11+), and `imsg` (`imsg --version`, expected `0.21.1`). Install missing dependencies (`brew install steipete/tap/imsg`, `bun install`). Do not continue until `bun test` and `bun run typecheck` pass.
3. Prepare `.env` from `.env.example` with my chosen `MCP_BASE_URL` and optional `MESSAGES_APPROVAL_ORIGIN`. Have me enter `APPROVAL_PASSWORD` myself (or configure `MESSAGES_APPROVAL_KEYCHAIN_ITEM` per `docs/background-service.md`) without pasting the password into this chat. Keep `MESSAGES_SEND=off` during setup.
4. Start the server (or compile, sign, and bootstrap the LaunchAgent if I chose background mode) and inspect the startup log. If any folder reports NOT readable, guide me to grant Full Disk Access to the exact binary or terminal app and re-check until Messages is readable.
5. If I chose a remote setup, follow the matching option in `docs/remote-access.md`. Never configure Tailscale Funnel, and never put Cloudflare Access on `/mcp`, `/.well-known/*`, `/register`, or `/token`. Verify the configured `/approvals` URL returns the sign-in page (HTTP 401 HTML) and `/mcp` rejects unauthenticated requests.
6. Guide me to connect my AI app to `<MCP_BASE_URL>/mcp`, complete OAuth approval in my browser, and share one test chat at `/approvals`.
7. Verify from the connected AI app:
   - `get_access_info` reports the expected access mode, sending state, and `/approvals` link.
   - `list_chats` lists only the allowed chat.
   - `read_chat` returns messages in `sender_text` for the allowed chat and returns an approval link for an unlisted chat (in `ask` mode).

Finish with the active `/mcp` URL, `/approvals` URL, Full Disk Access status for Messages/Attachments/Contacts, verification results, and any manual step still remaining.
```
