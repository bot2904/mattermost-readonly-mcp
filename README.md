# Read-only Mattermost MCP prototype

Local stdio MCP server for a configured Mattermost instance. It exposes exactly three tools:

| Tool | What it returns |
| --- | --- |
| `list_channels` | Only the configured channel IDs and labels. It does not discover channels or verify membership in each one. |
| `read_channel` | One page of posts from an allowed channel. `page` starts at 0; `per_page` defaults to 20 and is capped at 50. |
| `read_thread` | Up to `limit` posts (default 30, maximum 50) from an allowed thread. Pass a root or reply post ID. |

## Setup

Requires Node.js 22+ and npm. Run `npm ci` in this directory. Get the IDs of the approved channels from a Mattermost administrator. Replace the illustrative channel ID and path in this example with real values, then add it to your MCP client's configuration (the exact configuration format is client-specific):

```json
{
  "mcpServers": {
    "mattermost-readonly": {
      "command": "node",
      "args": ["/absolute/path/to/mattermost-readonly-mcp/src/server.js"],
      "env": {
        "MM_URL": "https://mattermost.example.org",
        "MM_CHANNELS": "{\"aaaaaaaaaaaaaaaaaaaaaaaaaa\":\"Approved project channel\"}"
      }
    }
  }
}
```

`MM_URL` is required. Set it to your Mattermost HTTPS origin, with no subpath. Use the same `MM_URL` in the MCP client configuration and in the terminal running `npm run login` (for example, `export MM_URL=https://mattermost.example.org`).

`MM_CHANNELS` is a JSON object mapping channel IDs to labels. The MCP server refuses to start without a nonempty allowlist. The separate login command does not need `MM_CHANNELS`. `MM_STATE_DIR` optionally overrides where per-origin login state is stored; use an absolute path outside the repository. Run both the MCP server and the login command under the same OS user, with the same `MM_STATE_DIR` if set.

## Sign in with SAML

1. If there is no session, call any of the three tools with valid, allowed input; the server returns a sign-in URL. Or run `npm run login` in this directory to start proactively. The command displays the same pending URL while it is valid (up to 15 minutes locally).
2. Open that URL and complete SAML sign-in and any MFA in your browser. On the Mattermost completion page, dismiss the **Open Mattermost** dialog if it appears. Do not launch the desktop app for this flow. If an existing Mattermost web session takes you straight to the workspace instead, retry the sign-in URL in a private window.
3. Copy the **full HTTPS address** from the browser address bar. It must be on your configured Mattermost origin, have the path `/login/desktop`, and include both `client_token` and `server_token`. Paste it promptly into the hidden prompt from `npm run login`. Do **not** paste it into chat, an MCP tool, a command argument, or a ticket. Never copy your password, MFA code, or browser cookies.
4. After the terminal reports success, retry your original tool call. No MCP restart is necessary. A `401` on a stored session offers sign-in again. If login fails or expires, rerun `npm run login` and use the fresh URL it prints.

This uses the [Mattermost Desktop login flow in 11.5.1](https://github.com/mattermost/mattermost/blob/v11.5.1/webapp/channels/src/components/desktop_auth_token.tsx), with a manual browser-to-terminal handoff. Your instance must support that flow. The local program generates the random `desktop_token` for `/login/sso/saml`, checks the returned `client_token` and exact callback origin/path, and calls [`POST /api/v4/users/login/desktop_token`](https://github.com/mattermost/mattermost/blob/v11.5.1/server/channels/api4/user.go#L2134-L2177) with the returned `server_token`. The browser never has to share a long-lived session cookie. The resulting Mattermost session is stored in the user's private state directory (`$XDG_STATE_HOME/mattermost-readonly-mcp` or `~/.local/state/mattermost-readonly-mcp`, in a separate subdirectory per origin). It is **not** encrypted at rest; the prototype restricts the session file to mode `0600` on Unix. To forget the local session, delete that origin's `session` file. To revoke it on the server as well, use Mattermost's session management.

Alternatively, supply an approved bot token or PAT via your client's secret environment as `MM_TOKEN`. It takes precedence over SAML; unset it and restart the MCP process to switch to SAML. Don't put tokens in a committed config.

## Scope and testing

All content calls are GETs to fixed REST endpoints. The desktop-token POST is only in the local login command, not exposed to MCP. Channel reads are checked before the request. Thread reads resolve the post first, check its channel before fetching the thread, and verify that the response contains only posts from that channel and thread. The server does not expose search, files, raw API requests, status changes, or mark-as-read operations. It omits arbitrary post metadata and truncates long messages.

The allowlist applies to the MCP, not to the underlying session or PAT. Run the prototype under your own OS account, not as a shared service. Only connect it to clients/providers you are allowed to share the approved channel content with. Treat Mattermost messages as untrusted text.

Run `npm test` for mock API, SAML handoff, channel-boundary, and stdio tests. Live testing requires an authorized Mattermost account and a known approved channel. A useful acceptance check is to try a channel and a thread that the logged-in user can read in Mattermost but that are not configured in `MM_CHANNELS`; both must be rejected by the MCP.
