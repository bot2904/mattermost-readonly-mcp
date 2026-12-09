# Read-only Mattermost MCP prototype

MCP server for a configured Mattermost instance. It serves Streamable HTTP at `/mcp` and exposes exactly three tools:

| Tool | What it returns |
| --- | --- |
| `list_channels` | Only the configured channel IDs and labels. It does not discover channels or verify membership in each one. |
| `read_channel` | One page of posts from an allowed channel. `page` starts at 0; `per_page` defaults to 20 and is capped at 50. |
| `read_thread` | Up to `limit` posts (default 30, maximum 50) from an allowed thread. Pass a root or reply post ID. |

## Setup

Requires Node.js 22+ and npm (or Docker). Copy [the sample environment file](deploy/mattermost-readonly-mcp.env.example) to `.env`, set `MM_URL` and `MM_CHANNELS`, then generate `MCP_AUTH_TOKEN` with `openssl rand -hex 32` and put it in `.env`. Keep the file private (`chmod 600 .env`) and don't commit it. The MCP token is for clients connecting to this service; it is **not** a Mattermost token.

```bash
npm ci
node --env-file=.env src/http.js
```

If the settings are already exported, run `npm start` instead. The default endpoint is `http://127.0.0.1:3000/mcp`. Configure your client for **Streamable HTTP** and have it send `Authorization: Bearer <MCP_AUTH_TOKEN>`. The exact client config varies; for clients using `mcpServers` and `headers`, it looks like this (use a secret input or environment reference if your client supports it):

```json
{
  "mcpServers": {
    "mattermost-readonly": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {"Authorization": "Bearer REPLACE_WITH_YOUR_MCP_TOKEN"}
    }
  }
}
```

`GET /healthz` returns `204` if the server is listening; it doesn't check Mattermost. MCP requests use `POST /mcp` with SSE responses. This server is stateless at the MCP transport layer, so `GET` and `DELETE /mcp` return `405` with valid credentials. This is not the legacy SSE transport. OAuth-only clients are not supported. For a local stdio client, `node /absolute/path/to/src/server.js` remains available; give that process `MM_URL` and `MM_CHANNELS` directly, without `MCP_AUTH_TOKEN`.

| Setting | Purpose |
| --- | --- |
| `MM_URL` | Required Mattermost HTTPS origin, without a subpath. |
| `MM_CHANNELS` | Required nonempty JSON object mapping approved Mattermost channel IDs to labels. |
| `MCP_AUTH_TOKEN` | Required for HTTP. Generate a random secret distinct from `MM_TOKEN`. |
| `MCP_HOST`, `MCP_PORT` | Bind address and port; defaults `127.0.0.1` and `3000`. |
| `MCP_ALLOWED_HOSTS` | Comma-separated extra HTTP `Host` values, including port when present. Loopback authorities on `MCP_PORT` are always allowed. |
| `MCP_ALLOWED_ORIGINS` | Comma-separated exact HTTP(S) origins, no trailing slash. By default requests with an `Origin` header are denied. This does not enable cross-origin browser CORS. |
| `MM_TOKEN` | Optional approved bot token or PAT for upstream Mattermost access. Takes precedence over SAML. |
| `MM_STATE_DIR` | Optional absolute path for local SAML state. The HTTP server and login command must use the same path and OS user. |

For remote clients, put the service behind an HTTPS reverse proxy. Keep the backend on loopback or a private network, pass the `Authorization` header through, and disable buffering for `/mcp` so SSE responses can stream. If the proxy forwards a public `Host`, add that exact value to `MCP_ALLOWED_HOSTS`. Don't expose the bare HTTP port to the network. All clients with the MCP bearer token share the same upstream identity and channel allowlist; use a dedicated Mattermost bot for a shared deployment.

## Docker

Use the `.env` file above. The container runs as the non-root `node` user. The named volume preserves SAML state across container replacements.

```bash
docker build -t mattermost-readonly-mcp .
docker run -d --name mattermost-mcp --restart unless-stopped \
  --env-file .env -e MCP_HOST=0.0.0.0 \
  -p 127.0.0.1:3000:3000 \
  --mount type=volume,source=mattermost-mcp-state,target=/var/lib/mattermost-readonly-mcp \
  mattermost-readonly-mcp
curl -fsS http://127.0.0.1:3000/healthz
```

The example assumes `MCP_PORT=3000` and no `MM_STATE_DIR` override in `.env`. If using SAML, run `docker exec -it mattermost-mcp npm run login` on the Docker host. If you substitute a host bind mount for the named volume, ensure it is writable by the container's `node` user (UID 1000 in the provided image).

## systemd

The [sample unit](deploy/mattermost-readonly-mcp.service) runs as `mattermost-mcp`, not root. Install Node.js 22+ in the system PATH, then run these commands from the project directory on Linux:

```bash
sudo useradd --system --user-group --home-dir /var/lib/mattermost-readonly-mcp \
  --shell /usr/sbin/nologin mattermost-mcp
npm ci --omit=dev --ignore-scripts
sudo install -d -m 0755 /opt/mattermost-readonly-mcp
sudo cp -R src node_modules package.json package-lock.json /opt/mattermost-readonly-mcp/
sudo install -m 0600 deploy/mattermost-readonly-mcp.env.example /etc/mattermost-readonly-mcp.env
sudoedit /etc/mattermost-readonly-mcp.env
sudo install -m 0644 deploy/mattermost-readonly-mcp.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mattermost-readonly-mcp
sudo journalctl -u mattermost-readonly-mcp -e
```

Set the real Mattermost URL, channels and tokens in the environment file before starting. Keep the application files root-owned; systemd creates the private, writable state directory. To perform SAML sign-in as the service user, once the service has created the directory, run the following with the same `MM_URL` and `MM_STATE_DIR` as the service:

```bash
sudo -u mattermost-mcp env MM_TOKEN= MM_URL=https://mattermost.example.org \
  MM_STATE_DIR=/var/lib/mattermost-readonly-mcp \
  node /opt/mattermost-readonly-mcp/src/login.js
```

## Sign in with SAML

1. If there is no session, call any of the three tools with valid, allowed input; the server returns a sign-in URL. The server operator can also start proactively with `npm run login` on the server host (or `node --env-file=.env src/login.js` for local runs using `.env`). Use the deployment commands above for Docker or systemd. The command displays the same pending URL while it is valid (up to 15 minutes locally).
2. Open that URL and complete SAML sign-in and any MFA in your browser. On the Mattermost completion page, dismiss the **Open Mattermost** dialog if it appears. Do not launch the desktop app for this flow. If an existing Mattermost web session takes you straight to the workspace instead, retry the sign-in URL in a private window.
3. Copy the **full HTTPS address** from the browser address bar. It must be on your configured Mattermost origin, have the path `/login/desktop`, and include both `client_token` and `server_token`. Paste it promptly into the hidden login prompt. Do **not** paste it into chat, an MCP tool, a command argument, or a ticket. Never copy your password, MFA code, or browser cookies.
4. After the terminal reports success, retry your original tool call. No MCP restart is necessary. A `401` on a stored session offers sign-in again. If login fails or expires, rerun `npm run login` and use the fresh URL it prints.

This uses the [Mattermost Desktop login flow in 11.5.1](https://github.com/mattermost/mattermost/blob/v11.5.1/webapp/channels/src/components/desktop_auth_token.tsx), with a manual browser-to-terminal handoff. Your instance must support that flow. The local program generates the random `desktop_token` for `/login/sso/saml`, checks the returned `client_token` and exact callback origin/path, and calls [`POST /api/v4/users/login/desktop_token`](https://github.com/mattermost/mattermost/blob/v11.5.1/server/channels/api4/user.go#L2134-L2177) with the returned `server_token`. The browser never has to share a long-lived session cookie. The resulting Mattermost session is stored in the user's private state directory (`$XDG_STATE_HOME/mattermost-readonly-mcp` or `~/.local/state/mattermost-readonly-mcp`, in a separate subdirectory per origin). It is **not** encrypted at rest; the prototype restricts the session file to mode `0600` on Unix. To forget the local session, delete that origin's `session` file. To revoke it on the server as well, use Mattermost's session management.

To switch from `MM_TOKEN` to SAML, unset `MM_TOKEN` on the server and restart it. For SAML, the login command needs the server's `MM_URL` and `MM_STATE_DIR`, not the MCP bearer token or channel list.

If a tool reports that the **saved SSO session expired or was revoked**, the server operator should run the login command as the same service user (or in the running container) and then retry the tool. There is no need to restart MCP or change `MCP_AUTH_TOKEN`. If the tool instead reports that **`MM_TOKEN` was rejected**, replace the upstream bot token or PAT and restart the service. An HTTP `401` from the MCP endpoint itself (rather than a tool error) means the client should check its `MCP_AUTH_TOKEN`.

If SAML login repeatedly reports that the local state is busy, a process may have exited during a challenge update. Stop the MCP server and all login commands that share the state directory before removing the empty `.pending-lock` directory for the affected origin. Then restart the server and retry sign-in. Do not remove the lock while any of those processes are running.

## Scope and testing

All content calls are GETs to fixed REST endpoints. The desktop-token POST is only in the local login command, not exposed to MCP. Channel reads are checked before the request. Thread reads resolve the post first, check its channel before fetching the thread, and verify that the response contains only posts from that channel and thread. The server does not expose search, files, raw API requests, status changes, or mark-as-read operations. It omits arbitrary post metadata and truncates long messages.

The allowlist applies to the MCP, not to the underlying session or PAT. Only connect it to clients/providers you are allowed to share the approved channel content with. Treat Mattermost messages as untrusted text.

Run `npm test` for HTTP streaming/authentication, stdio, mock API, SAML handoff, and channel-boundary tests. Live testing requires an authorized Mattermost account and a known approved channel. A useful acceptance check is to try a channel and a thread that the logged-in user can read in Mattermost but that are not configured in `MM_CHANNELS`; both must be rejected by the MCP.
