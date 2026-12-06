# Connect remotely and approve from your phone

`apple-messages-mcp` has two separate web surfaces:

- **MCP and OAuth routes** (`/mcp`, `/authorize`, `/token`, `/register`, `/pair`, and `/.well-known/*`) used by your AI apps.
- **The approval page** (`/approvals` and `/approvals/*`) used only by your own browser to approve chats, review one-time searches, manage connected apps, and review outgoing drafts.

Keep the server listening on `127.0.0.1:3460` and expose only what your setup needs over HTTPS. To have a coding agent walk through these steps with you, use the [agent setup prompt](agent-setup-prompt.md).

## Compare remote setups

Choose the setup that matches where your AI apps run and how you want to protect `/approvals`:

| Setup | Best for | Pros | Tradeoffs |
| --- | --- | --- | --- |
| **Tailscale Serve only** | AI apps running on your own devices (laptop, second Mac) | Private HTTPS (`*.ts.net`), nothing exposed to the public internet, no custom domain needed | Cloud AI servers (Claude.ai, ChatGPT) are not on your tailnet and cannot connect |
| **Cloudflare Tunnel + Cloudflare Access** | Cloud and mobile AI apps with one vendor and no VPN app on your phone | Single HTTPS domain; Cloudflare Access protects `/approvals`, `/authorize`, and `/pair` at the edge | Requires a domain on Cloudflare; fresh browser sessions sign in through Access and then `APPROVAL_PASSWORD` |
| **Cloudflare Tunnel + Tailscale Serve** | Cloud and mobile AI apps with `/approvals` completely off the public internet | Cloudflare exposes only `/mcp` and OAuth routes; `/approvals` stays private on your tailnet via `MESSAGES_APPROVAL_ORIGIN` | Uses two networking tools |
| **MacRemote + Tailscale Serve** | Existing [MacRemote](https://github.com/viticci/MacRemote) users | MacRemote handles the Cloudflare tunnel in a Mac GUI while Tailscale handles phone approvals | Multiple agents routed through one MacRemote connection share that connection's chat permissions |

> [!WARNING]
> Do not expose `apple-messages-mcp` with **Tailscale Funnel**. Funnel publishes the entire local port (including `/approvals`) directly to the public internet with no path filtering, edge WAF, or Access gate, and publishes your tailnet hostname in public Certificate Transparency logs.

## Option 1: Tailscale Serve only (private to your own devices)

Use this path when your AI apps run on your own Tailscale devices rather than cloud services. Nothing is exposed to the public internet.

1. Enable HTTPS certificates in your Tailscale admin console (**DNS > HTTPS Certificates**).
2. Publish the local server over private HTTPS on your tailnet:

   ```bash
   tailscale serve --bg --https=8460 http://127.0.0.1:3460
   ```

3. Set `MCP_BASE_URL` in `.env` to your Mac's Tailscale HTTPS address and restart `apple-messages-mcp`:

   ```dotenv
   MCP_BASE_URL=https://<your-mac>.<your-tailnet>.ts.net:8460
   ```

4. Connect AI apps on your other Tailscale devices to `https://<your-mac>.<your-tailnet>.ts.net:8460/mcp`, and open `https://<your-mac>.<your-tailnet>.ts.net:8460/approvals` in your phone or laptop browser.

## Option 2: Cloudflare Tunnel and Cloudflare Access (Cloudflare-only)

Use this path for cloud or mobile AI apps (such as Claude and ChatGPT) when you own a domain on Cloudflare and do not want a VPN app on your phone.

1. Create a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) on your Mac and add a public hostname (for example, `messages.example.com`) pointing to `http://127.0.0.1:3460`.
2. In Cloudflare Zero Trust (**Access > Applications**), create path-based Self-hosted Access applications covering only the browser routes you visit yourself, with a policy allowing only your identity:
   - `messages.example.com/approvals*`
   - `messages.example.com/authorize`
   - `messages.example.com/pair`
3. Leave `/mcp`, `/.well-known/*`, `/register`, and `/token` **outside** Cloudflare Access so AI apps can discover OAuth metadata, register, exchange tokens, and call `/mcp`.
4. Set `MCP_BASE_URL` in `.env` and restart `apple-messages-mcp`:

   ```dotenv
   MCP_BASE_URL=https://messages.example.com
   ```

5. Connect your AI app to `https://messages.example.com/mcp`. When your browser opens `/authorize` or `/approvals`, sign in through Cloudflare Access first and then enter `APPROVAL_PASSWORD`.

> [!WARNING]
> Do not attach Cloudflare Access to the entire hostname (`messages.example.com/*`). Protecting the whole host blocks `/mcp` and `/.well-known/*` so AI apps cannot connect.

## Option 3: Cloudflare Tunnel and Tailscale Serve (public MCP, private approvals)

Use this path for cloud or mobile AI apps when you want `/approvals` completely unreachable from the public internet.

1. Set up a Cloudflare Tunnel for your domain (for example, `messages.example.com`) forwarding only the MCP and OAuth routes (`/mcp`, `/authorize`, `/token`, `/register`, `/pair`, and `/.well-known/*`) to `http://127.0.0.1:3460`, and returning `404` or `403` for `/approvals*`. Optionally protect `/authorize` and `/pair` with Cloudflare Access as in Option 2.
2. Expose `/approvals` privately on your Tailscale network using Tailscale Serve:

   ```bash
   tailscale serve --bg --https=8460 --set-path=/approvals http://127.0.0.1:3460/approvals
   ```

3. Set both origins in `.env` and restart `apple-messages-mcp`:

   ```dotenv
   MCP_BASE_URL=https://messages.example.com
   MESSAGES_APPROVAL_ORIGIN=https://<your-mac>.<your-tailnet>.ts.net:8460
   ```

4. Connect cloud AI apps to `https://messages.example.com/mcp`. Approval links returned by the server now point to `https://<your-mac>.<your-tailnet>.ts.net:8460/approvals/...`, reachable only from your Tailscale devices.

## Option 4: MacRemote and Tailscale Serve

Use this path if you already run [MacRemote](https://github.com/viticci/MacRemote) to expose local MCP servers to cloud AI agents.

1. Keep `apple-messages-mcp` local on loopback:

   ```dotenv
   MCP_BASE_URL=http://127.0.0.1:3460
   ```

2. Add `http://127.0.0.1:3460/mcp` in MacRemote and complete the OAuth sign-in in your Mac's browser using `APPROVAL_PASSWORD`.
3. Expose `/approvals` to your phone over Tailscale Serve:

   ```bash
   tailscale serve --bg --https=8460 --set-path=/approvals http://127.0.0.1:3460/approvals
   ```

4. Add `MESSAGES_APPROVAL_ORIGIN` to `.env` and restart `apple-messages-mcp`:

   ```dotenv
   MESSAGES_APPROVAL_ORIGIN=https://<your-mac>.<your-tailnet>.ts.net:8460
   ```

All agents connected through MacRemote share that single upstream connection's chat permissions. If you want separate chat lists for Claude and ChatGPT, connect them directly using Option 2 or Option 3 instead.
