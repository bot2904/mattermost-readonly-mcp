import {homedir} from 'node:os';
import {isAbsolute, join, resolve} from 'node:path';
import {z} from 'zod';

export const mattermostId = z.string().regex(/^[a-z0-9]{26}$/, 'Expected a Mattermost ID');
export function loadConnection(env = process.env) {
  if (!env.MM_URL?.trim()) throw new Error('Set MM_URL to your Mattermost HTTPS origin (e.g. https://mattermost.example.org).');
  let url;
  try {
    url = new URL(env.MM_URL);
  } catch {
    throw new Error('MM_URL must be an HTTPS origin.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('MM_URL must be an HTTPS origin (no credentials, path, query, or fragment).');
  }
  const stateDir = env.MM_STATE_DIR ?? join(
    isAbsolute(env.XDG_STATE_HOME ?? '') ? env.XDG_STATE_HOME : join(homedir(), '.local', 'state'),
    'mattermost-readonly-mcp',
  );
  if (!isAbsolute(stateDir)) throw new Error('MM_STATE_DIR must be an absolute path.');
  const token = env.MM_TOKEN?.trim() || null;
  if (token && !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new Error('MM_TOKEN is not a valid bearer token.');
  }
  return {origin: url.origin, stateDir: resolve(stateDir), token};
}

export function loadChannels(env = process.env) {
  const invalid = 'Set MM_CHANNELS to a nonempty JSON object mapping Mattermost channel IDs to labels.';
  let value;
  try {
    value = JSON.parse(env.MM_CHANNELS ?? 'null');
  } catch {
    throw new Error(invalid);
  }
  const parsed = z.record(mattermostId, z.string().trim().min(1).max(128)).safeParse(value);
  if (!parsed.success || Object.keys(parsed.data).length === 0) throw new Error(invalid);
  return new Map(Object.entries(parsed.data));
}
