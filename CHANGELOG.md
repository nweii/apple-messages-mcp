# Changelog

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## Unreleased

### Security

- The OAuth token store holds SHA-256 hashes instead of usable access tokens. Existing tokens convert when the server starts, and connected apps stay signed in. Before going back to an earlier version, delete the token store and reconnect each app: earlier versions would accept the stored hashes as tokens.

## 0.1.1 - 2026-12-15

### Removed

- The server no longer watches the imsg executable for upgrades or flags unsupported RPC methods on the approval page. `get_access_info` still reports the running imsg version and available features. Clients can drop the optional `imsg_upgrade` field.

## 0.1.0 - 2026-12-15

The first tagged release of Apple Messages MCP lets you share individual Messages conversations with an AI app from a Mac you control. Sending is off by default.

[Set up the server](https://github.com/nweii/apple-messages-mcp/blob/v0.1.0/README.md#setup) with Bun and [imsg 0.22.0](https://github.com/openclaw/imsg/releases/tag/v0.22.0). This is a source release.

### Added

- Approve a conversation for one app for 24 hours or until you revoke access. The private approval page shows renamed groups alongside the names you approved.
- Read recent messages, search conversations, open attachments and list scheduled texts. Chat history includes reactions, reply links and group name changes. Request edit history separately.
- Search macOS Contacts by name, phone number or email. Contact search is independent of chat permissions.
- Review outgoing drafts before sending. With a compatible imsg bridge, you can send multipart messages, formatted text, animated effects and third-party app balloons.
- Schedule messages with a separate opt-in. Set `MESSAGES_SEND_LATER=on` only if you accept that other software on the Mac may see scheduled text in process arguments.
- Check available features with `get_access_info`. On supported Macs, request an iCloud sync when messages appear stale.
- See new imsg RPC methods on the approval page after an upgrade. The server checks for changes locally and leaves new methods disabled.
