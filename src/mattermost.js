import {z} from 'zod';
import {mattermostId} from './config.js';
import {loginInstructions} from './auth.js';

export class ToolError extends Error {}

const postSchema = z.object({
  id: mattermostId,
  channel_id: mattermostId,
  root_id: z.union([mattermostId, z.literal('')]).default(''),
  user_id: z.string().max(26).optional(),
  message: z.string(),
  create_at: z.number().optional(),
  update_at: z.number().optional(),
  delete_at: z.number().optional(),
});
const postListSchema = z.object({
  order: z.array(mattermostId).nullable().transform((order) => order ?? []),
  posts: z.record(mattermostId, postSchema),
});
const messageLimit = 4000;

function projectPosts(value, channelId, limit, rootId) {
  const parsed = postListSchema.safeParse(value);
  if (!parsed.success) throw new ToolError('Mattermost returned an unexpected post list.');
  const {order, posts} = parsed.data;
  // Check all returned posts, including entries not in `order` or beyond the requested limit.
  for (const [id, post] of Object.entries(posts)) {
    if (post.id !== id || post.channel_id !== channelId || (rootId && (post.root_id || id) !== rootId)) {
      throw new ToolError('Mattermost returned posts outside the requested channel or thread.');
    }
  }
  if (order.some((id) => !Object.hasOwn(posts, id))) {
    throw new ToolError('Mattermost returned an incomplete post list.');
  }
  return order.filter((id) => !posts[id].delete_at).slice(0, limit).map((id) => {
    const {delete_at, message, ...fields} = posts[id];
    return {...fields, message: message.slice(0, messageLimit), ...(message.length > messageLimit && {message_truncated: true})};
  });
}

const redirects = new Set([301, 302, 303, 307, 308]);

function isLoginRedirect(response, origin) {
  const location = response.headers.get('Location');
  if (!location) return false;
  try {
    const url = new URL(location, response.url || origin);
    return url.protocol === 'https:' && url.origin === origin && ['/login', '/login/sso/saml', '/login/desktop'].includes(url.pathname);
  } catch {
    return false;
  }
}

const loginStateHelp = 'Ask the server operator to check MM_STATE_DIR and its ownership and permissions, then run npm run login as the service user.';

export class Mattermost {
  constructor(config, loginState, fetchImpl = globalThis.fetch) {
    this.config = config;
    this.state = loginState;
    this.fetch = fetchImpl;
  }

  authRequired(status) {
    if (this.config.token) {
      return new ToolError(`Mattermost did not accept the configured MM_TOKEN (upstream HTTP ${status}). Ask the server operator to verify or replace the Mattermost bot token or PAT, then restart the MCP server. This is separate from MCP_AUTH_TOKEN. To use SAML instead, unset MM_TOKEN, restart, and run npm run login.`);
    }
    const reason = status === 401
      ? 'The saved Mattermost SSO session has expired or been revoked (upstream HTTP 401).'
      : status
        ? `Mattermost redirected the API request to sign-in (upstream HTTP ${status}). The saved SSO session may have expired.`
        : 'No Mattermost SSO session is saved for this server.';
    try {
      return new ToolError(loginInstructions(reason, this.state.begin()));
    } catch {
      return new ToolError(`${reason} Could not prepare the SAML sign-in URL. ${loginStateHelp}`);
    }
  }

  async request(path, options) {
    try {
      return await this.fetch(new URL(path, this.config.origin), {
        ...options,
        // Inspect GET redirects for a sign-in response without ever forwarding credentials.
        redirect: options.method === 'GET' ? 'manual' : 'error',
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new ToolError('Could not reach the Mattermost API securely (connection, timeout, or redirect).');
    }
  }

  async get(path, query) {
    let token;
    try {
      token = this.config.token ?? this.state.session();
    } catch {
      throw new ToolError(`Could not read the saved Mattermost SSO session. ${loginStateHelp}`);
    }
    if (!token) throw this.authRequired();
    const suffix = query ? `?${new URLSearchParams(query)}` : '';
    const res = await this.request(`${path}${suffix}`, {
      method: 'GET', headers: {Accept: 'application/json', Authorization: `Bearer ${token}`},
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 401) throw this.authRequired(res.status);
      if (redirects.has(res.status)) {
        if (isLoginRedirect(res, this.config.origin)) throw this.authRequired(res.status);
        throw new ToolError(`Mattermost returned an unexpected redirect (upstream HTTP ${res.status}). It was not followed. Ask the server operator to check MM_URL and the reverse proxy's API authentication settings.`);
      }
      if (res.status === 403 || res.status === 404) {
        throw new ToolError('Mattermost resource not found or not accessible. Check that the configured Mattermost identity has permission to read it.');
      }
      throw new ToolError(`Mattermost API returned HTTP ${res.status}.`);
    }
    try {
      return await res.json();
    } catch {
      throw new ToolError('Mattermost did not return valid JSON.');
    }
  }

  async exchangeDesktopToken(serverToken) {
    const response = await this.request('/api/v4/users/login/desktop_token', {
      method: 'POST',
      headers: {Accept: 'application/json', 'Content-Type': 'application/json'},
      body: JSON.stringify({token: serverToken, device_id: ''}),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401) {
        throw new ToolError('Mattermost rejected the desktop handoff (HTTP 401). The callback may have expired or already been used. Run npm run login again and use the new sign-in URL.');
      }
      throw new ToolError(`Mattermost rejected the desktop handoff (HTTP ${response.status}). Run npm run login again, or ask the Mattermost administrator if the error persists.`);
    }
    const session = response.headers.get('Token') ?? response.headers.getSetCookie()
      .map((cookie) => /^MMAUTHTOKEN=([^;]+)/.exec(cookie)?.[1]).find(Boolean);
    await response.body?.cancel();
    return session;
  }
}

export function channelTools(channels, mattermost) {
  const requireChannel = (id) => {
    if (!channels.has(id)) throw new ToolError('Channel is not in the configured allowlist.');
  };
  return {
    async list_channels() {
      await mattermost.get('/api/v4/users/me');
      return {channels: Array.from(channels, ([channel_id, label]) => ({channel_id, label}))};
    },
    async read_channel({channel_id, page = 0, per_page = 20}) {
      requireChannel(channel_id);
      const payload = await mattermost.get(`/api/v4/channels/${channel_id}/posts`, {page, per_page});
      return {channel_id, page, per_page, posts: projectPosts(payload, channel_id, per_page)};
    },
    async read_thread({post_id, limit = 30}) {
      const post = postSchema.safeParse(await mattermost.get(`/api/v4/posts/${post_id}`));
      if (!post.success || post.data.id !== post_id) throw new ToolError('Mattermost returned an unexpected post.');
      const {channel_id, root_id} = post.data;
      requireChannel(channel_id);
      const payload = await mattermost.get(`/api/v4/posts/${post_id}/thread`, {perPage: limit});
      return {post_id, channel_id, limit, posts: projectPosts(payload, channel_id, limit, root_id || post_id)};
    },
  };
}
