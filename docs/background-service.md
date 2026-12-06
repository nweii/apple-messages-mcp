# Run apple-messages-mcp as a macOS background service

Compiling `apple-messages-mcp` into a single binary and running it as a `launchd` LaunchAgent keeps the server online automatically and lets macOS attach Full Disk Access to that one executable. The `imsg` helper process inherits that permission from the compiled binary.

> [!TIP]
> You do not need to carry out these steps by hand. Paste the [agent setup prompt](agent-setup-prompt.md) into Claude Code or Codex on your Mac so the agent can build, sign, and write the LaunchAgent plist for you, pausing only when you need to enter passwords or click macOS permission dialogs.

## 1. Build and sign the binary

Compile `dist/apple-messages-mcp` from the repository root:

```bash
bun run build
```

The compiled binary loads `.env` from its working directory.

If you plan to rebuild after updates, sign the binary with a consistent code-signing identity and bundle identifier before granting Full Disk Access. macOS can drop Full Disk Access whenever an unsigned or ad-hoc build changes.

```bash
codesign --force --sign "$SIGNING_IDENTITY" --identifier com.example.apple-messages-mcp dist/apple-messages-mcp
```

Copy `dist/apple-messages-mcp` and your `.env` file into a stable directory (for example, `~/Library/Application Support/apple-messages-mcp/` or `~/services/apple-messages-mcp/`) so `launchd` always runs from one location.

## 2. Optional: store the approval password in macOS Keychain

Instead of keeping `APPROVAL_PASSWORD` in `.env`, you can store it in your macOS login Keychain.

1. Add a generic-password item whose account matches your macOS username (`whoami`):

   ```bash
   security add-generic-password -a "$USER" -s "apple-messages-mcp approvals" -w
   ```

2. Remove `APPROVAL_PASSWORD` from `.env` and add:

   ```dotenv
   MESSAGES_APPROVAL_KEYCHAIN_ITEM=apple-messages-mcp approvals
   ```

3. Open **Keychain Access**, find the `apple-messages-mcp approvals` item, open **Access Control**, and allow your compiled `apple-messages-mcp` binary to access it without asking for confirmation. A background LaunchAgent cannot answer an interactive Keychain prompt.

## 3. Create the LaunchAgent

Save a plist file at `~/Library/LaunchAgents/com.example.apple-messages-mcp.plist`, replacing `/Users/you/services/apple-messages-mcp` with your actual directory and confirming that `PATH` includes Homebrew (`/opt/homebrew/bin` on Apple Silicon or `/usr/local/bin` on Intel) so the server can find `imsg`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.example.apple-messages-mcp</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/you/services/apple-messages-mcp/apple-messages-mcp</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/you/services/apple-messages-mcp</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/you/Library/Logs/apple-messages-mcp.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/you/Library/Logs/apple-messages-mcp.log</string>
</dict>
</plist>
```

Load and start the LaunchAgent:

```bash
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.example.apple-messages-mcp.plist
```

After updating the binary or `.env`, restart the service:

```bash
launchctl kickstart -k "gui/$(id -u)/com.example.apple-messages-mcp"
```

Check `~/Library/Logs/apple-messages-mcp.log` to confirm startup, `imsg` version, and folder readability.

## 4. Grant Full Disk Access

macOS checks each data source independently:

- Messages database (`~/Library/Messages`)
- Attachments folder (`~/Library/Messages/Attachments`)
- Contacts (`~/Library/Application Support/AddressBook`)

Open **System Settings > Privacy & Security > Full Disk Access** and add your compiled `apple-messages-mcp` binary.

On macOS 27.3 and later, grant the compiled binary access to `~/Library/Messages` and `~/Library/Application Support/AddressBook` and choose **Always Allow**, because a background LaunchAgent cannot click interactive prompts. Grants made before macOS 27.3 stay in effect.

If you do not want connected AI apps to search macOS Contacts via `search_contacts`, leave `~/Library/Application Support/AddressBook` ungranted. Messages reading and attachments still work.

## Health checks

When `HEALTH_TOKEN` is set in `.env`, two endpoints accept `Authorization: Bearer <HEALTH_TOKEN>`:

- `GET /health` checks `imsg` liveness and returns `{ ok, version, uptime_seconds }` (or `503` if `imsg` fails).
- `GET /health/messages` returns `{ imsg_version, messages_db, attachments, contacts, last_sleep }`.

```bash
curl -H "Authorization: Bearer $HEALTH_TOKEN" http://127.0.0.1:3460/health/messages
```

When `HEALTH_TOKEN` is unset, both routes return `404`.

## Sleep recovery

A one-minute timer detects when your Mac wakes from sleep (any tick firing more than two minutes late). On wake, the server logs the sleep interval, restarts `imsg`, re-resolves `MESSAGES_ALLOWLIST`, and adds a `notice` field to tool results for 10 minutes noting that messages received during sleep may still be syncing.
