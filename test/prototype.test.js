import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {LoginState} from '../src/auth.js';
import {loadChannels, loadConnection} from '../src/config.js';
import {Mattermost} from '../src/mattermost.js';
import {createServer} from '../src/server.js';

const allowed = 'a'.repeat(26);
const denied = 'b'.repeat(26);
const root = 'r'.repeat(26);
const reply = 'p'.repeat(26);
const other = 'x'.repeat(26);
const origin = 'https://mattermost.example.test';
const handoffToken = 'Z'.repeat(64);
const savedSession = 'simulated-session-token';
const channels = new Map([[allowed, 'Approved channel']]);

function stateFor(t, now) {
  const stateDir = mkdtempSync(join(tmpdir(), 'mattermost-test-'));
  t.after(() => rmSync(stateDir, {recursive: true, force: true}));
  const connection = {origin, stateDir, token: null};
  return {connection, state: new LoginState(connection, now)};
}

function callbackFor(loginUrl) {
  const callback = new URL('/login/desktop', origin);
  callback.searchParams.set('client_token', new URL(loginUrl).searchParams.get('desktop_token'));
  callback.searchParams.set('server_token', handoffToken);
  return callback;
}

async function usingMcp(t, connection, fetchImpl) {
  const server = createServer({connection, channels, fetchImpl});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test-client', version: '1.0.0'});
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a);
  await client.connect(b);
  return client;
}

const post = (id, channel_id = allowed, root_id = '') => ({id, channel_id, root_id, message: `message ${id}`, props: {hidden: 'ignored'}, create_at: 5});
const postList = (posts) => ({order: posts.map(({id}) => id), posts: Object.fromEntries(posts.map((p) => [p.id, p]))});
const call = (client, name, args = {}) => client.callTool({name, arguments: args});
const body = (result) => result.content[0].text;

test('configuration rejects empty allowlists, invalid IDs, and insecure origins', () => {
  for (const raw of [undefined, '{}', '[]', 'bogus', '{"*":"Everything"}', '{"__proto__":"Everything"}']) {
    assert.throws(() => loadChannels({MM_CHANNELS: raw}), /MM_CHANNELS/);
  }
  assert.deepEqual(loadChannels({MM_CHANNELS: JSON.stringify(Object.fromEntries(channels))}), channels);
  for (const MM_URL of [undefined, '', '  ']) {
    assert.throws(() => loadConnection({MM_URL}), /Set MM_URL/);
  }
  assert.equal(loadConnection({MM_URL: `${origin}/`}).origin, origin);
  for (const MM_URL of ['http://example.test', 'https://alice@example.test', 'https://example.test/sub']) {
    assert.throws(() => loadConnection({MM_URL}), /HTTPS origin/);
  }
});

test('stdio-compatible MCP surface lists only the configured tools and rejects out-of-scope reads', async (t) => {
  const {connection} = stateFor(t);
  const paths = [];
  const client = await usingMcp(t, {...connection, token: 'test-pat'}, (url, opts) => {
    assert.equal(url.origin, origin);
    assert.equal(opts.headers.Authorization, 'Bearer test-pat');
    assert.equal(opts.method, 'GET');
    assert.equal(opts.redirect, 'manual');
    paths.push(url.pathname + url.search);
    switch (url.pathname) {
      case '/api/v4/users/me': return Response.json({id: 'not sent to MCP'});
      case `/api/v4/channels/${allowed}/posts`: return Response.json(postList([post(root)]));
      case `/api/v4/posts/${reply}`: return Response.json(post(reply, allowed, root));
      case `/api/v4/posts/${reply}/thread`: return Response.json(postList([post(root), post(reply, allowed, root)]));
      case `/api/v4/posts/${other}`: return Response.json(post(other, denied));
      default: assert.fail(`Unexpected path ${url.pathname}`);
    }
  });
  const {tools} = await client.listTools();
  assert.deepEqual(tools.map(({name}) => name).sort(), ['list_channels', 'read_channel', 'read_thread']);
  assert.ok(tools.every(({annotations}) => annotations.readOnlyHint));
  assert.deepEqual(JSON.parse(body(await call(client, 'list_channels'))), {channels: [{channel_id: allowed, label: channels.get(allowed)}]});
  const history = JSON.parse(body(await call(client, 'read_channel', {channel_id: allowed, page: 1, per_page: 2})));
  assert.equal(history.posts[0].id, root);
  assert.ok(!Object.hasOwn(history.posts[0], 'props'));
  const thread = JSON.parse(body(await call(client, 'read_thread', {post_id: reply})));
  assert.deepEqual(thread.posts.map(({id}) => id), [root, reply]);
  assert.match(body(await call(client, 'read_channel', {channel_id: denied})), /allowlist/);
  const rejectedThread = await call(client, 'read_thread', {post_id: other});
  assert.equal(rejectedThread.isError, true);
  assert.match(body(rejectedThread), /allowlist/);
  assert.doesNotMatch(body(rejectedThread), /message/);
  assert.equal((await call(client, 'read_channel', {channel_id: allowed, per_page: 500})).isError, true);
  assert.deepEqual(paths, ['/api/v4/users/me', `/api/v4/channels/${allowed}/posts?page=1&per_page=2`, `/api/v4/posts/${reply}`, `/api/v4/posts/${reply}/thread?perPage=30`, `/api/v4/posts/${other}`]);
});

test('both read tools reject foreign posts anywhere in an upstream post map', async (t) => {
  const {connection} = stateFor(t);
  const payload = postList([post(root), post(other, denied)]);
  payload.order = [root];
  const client = await usingMcp(t, {...connection, token: 'test-pat'}, (url) =>
    Response.json(url.pathname === `/api/v4/posts/${root}` ? post(root) : payload));
  for (const result of [await call(client, 'read_thread', {post_id: root}), await call(client, 'read_channel', {channel_id: allowed})]) {
    assert.equal(result.isError, true);
    assert.match(body(result), /outside the requested/);
    assert.doesNotMatch(body(result), /message/);
  }
});

test('missing or expired credentials prompt for Desktop SAML; no MCP restart is needed', async (t) => {
  const {connection, state} = stateFor(t);
  let requests = 0;
  let authenticated = true;
  const client = await usingMcp(t, connection, (_url, opts) => {
    ++requests;
    assert.equal(opts.headers.Authorization, `Bearer ${savedSession}`);
    return authenticated ? Response.json({id: 'ignored'}) : new Response('Do not return this body', {status: 401});
  });
  const unauth = await call(client, 'list_channels');
  assert.equal(unauth.isError, true);
  assert.match(body(unauth), /^No Mattermost SSO session is saved/);
  assert.equal(requests, 0);
  const loginUrl = state.begin();
  assert.match(body(unauth), /npm run login/);
  assert.ok(body(unauth).includes(loginUrl));
  assert.match(loginUrl, /\/login\/sso\/saml\?desktop_token=[a-f0-9]{64}$/);
  const callback = callbackFor(loginUrl);
  const api = new Mattermost(connection, state, (url, opts) => {
    assert.equal(url.href, `${origin}/api/v4/users/login/desktop_token`);
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.method, 'POST');
    assert.equal(opts.headers.Authorization, undefined);
    assert.deepEqual(JSON.parse(opts.body), {token: handoffToken, device_id: ''});
    return Response.json({id: 'ignored'}, {headers: {Token: savedSession}});
  });
  await state.complete(callback.href, (token) => api.exchangeDesktopToken(token));
  assert.equal(state.session(), savedSession);
  if (process.platform !== 'win32') assert.equal(statSync(join(state.dir, 'session')).mode & 0o777, 0o600);
  assert.equal((await call(client, 'list_channels')).isError, undefined);
  assert.equal(requests, 1);
  authenticated = false;
  const stale = await call(client, 'list_channels');
  assert.equal(stale.isError, true);
  assert.match(body(stale), /SSO session has expired or been revoked \(upstream HTTP 401\)/);
  assert.match(body(stale), /the same MM_URL and MM_STATE_DIR/);
  assert.match(body(stale), /No MCP restart is needed/);
  assert.notEqual(state.begin(), loginUrl);
  assert.ok(body(stale).includes(state.begin()));
  assert.doesNotMatch(body(stale), /Do not return|simulated-session-token/);
});

test('callback validates origin, path, nonce, duplicates and expiry before exchanging', async (t) => {
  let now = 1;
  const {state} = stateFor(t, () => now);
  const callback = callbackFor(state.begin());
  const wrongOrigin = new URL(callback); wrongOrigin.host = 'elsewhere.test';
  const wrongPath = new URL(callback); wrongPath.pathname = '/other';
  const wrongNonce = new URL(callback); wrongNonce.searchParams.set('client_token', 'd'.repeat(64));
  const duplicate = new URL(callback); duplicate.searchParams.append('server_token', handoffToken);
  const noExchange = () => assert.fail('Unexpected token exchange');
  for (const url of [wrongOrigin, wrongPath, wrongNonce, duplicate]) {
    await assert.rejects(state.complete(url.href, noExchange), /callback/i);
  }
  now += 16 * 60_000;
  await assert.rejects(state.complete(callback.href, noExchange), /No current login/);
  const fresh = callbackFor(state.begin());
  await state.complete(fresh.href, async () => savedSession);
  await assert.rejects(state.complete(fresh.href, noExchange), /No current login/);
});

test('rejects storage with permissions that expose the local session to other users', {skip: process.platform === 'win32'}, async (t) => {
  const {state} = stateFor(t);
  await state.complete(callbackFor(state.begin()).href, async () => savedSession);
  chmodSync(join(state.dir, 'session'), 0o644);
  assert.throws(() => state.session(), /private and owned/);
});

test('uses the Mattermost-specific cookie if a proxy strips the login response token header', async (t) => {
  const {connection, state} = stateFor(t);
  const api = new Mattermost(connection, state, () => new Response(null, {
    headers: [['Set-Cookie', 'MMUSERID=unused'], ['Set-Cookie', `MMAUTHTOKEN=${savedSession}; Path=/; Secure; HttpOnly`]],
  }));
  assert.equal(await api.exchangeDesktopToken(handoffToken), savedSession);
});

test('real stdio server returns a sign-in URL without writing non-protocol output to stdout', async (t) => {
  const {connection} = stateFor(t);
  const transport = new StdioClientTransport({command: process.execPath, args: ['src/server.js'], env: {
    MM_URL: connection.origin,
    MM_STATE_DIR: connection.stateDir,
    MM_TOKEN: '',
    MM_CHANNELS: JSON.stringify(Object.fromEntries(channels)),
  }});
  const client = new Client({name: 'stdio-test-client', version: '1.0.0'});
  t.after(() => client.close());
  await client.connect(transport);
  const result = await call(client, 'list_channels');
  assert.equal(result.isError, true);
  assert.ok(body(result).includes(`${origin}/login/sso/saml?desktop_token=`));
});

test('a rejected bot token or PAT instructs the operator to replace MM_TOKEN, not sign in via SAML', async (t) => {
  const {connection, state} = stateFor(t);
  const token = 'secret-bot-token';
  const client = await usingMcp(t, {...connection, token}, () => new Response('private API response', {status: 401}));
  const result = await call(client, 'list_channels');
  assert.equal(result.isError, true);
  assert.match(body(result), /MM_TOKEN \(upstream HTTP 401\)/);
  assert.match(body(result), /replace.*restart/);
  assert.match(body(result), /separate from MCP_AUTH_TOKEN/);
  assert.doesNotMatch(body(result), /secret-bot-token|private API response|desktop_token=/);
  assert.equal(state.pending(), null);
});

test('only same-origin login redirects offer reauthentication; permission errors do not', async (t) => {
  const {connection, state} = stateFor(t);
  await state.complete(callbackFor(state.begin()).href, async () => savedSession);
  let upstream;
  const client = await usingMcp(t, connection, (url, opts) => {
    assert.equal(url.origin, origin);
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.headers.Authorization, `Bearer ${savedSession}`);
    return upstream;
  });
  for (const status of [403, 404]) {
    upstream = new Response(null, {status});
    const result = await call(client, 'read_channel', {channel_id: allowed});
    assert.equal(result.isError, true);
    assert.match(body(result), /permission to read it/);
    assert.doesNotMatch(body(result), /desktop_token=|npm run login/);
  }
  for (const location of ['/other', 'https://other.example.test/login?token=private']) {
    upstream = new Response(null, {status: 302, headers: {Location: location}});
    const result = await call(client, 'list_channels');
    assert.match(body(result), /unexpected redirect.*was not followed/);
    assert.doesNotMatch(body(result), /private|other\.example|desktop_token=/);
  }
  assert.equal(state.pending(), null);
  upstream = new Response(null, {status: 302, headers: {Location: '/login?token=private'}});
  const result = await call(client, 'list_channels');
  assert.match(body(result), /redirected the API request to sign-in.*SSO session may have expired/);
  assert.ok(body(result).includes(state.begin()));
  assert.doesNotMatch(body(result), /token=private/);
});

test('an expired or used Desktop handoff tells the operator to get a new URL', async (t) => {
  const {connection, state} = stateFor(t);
  const api = new Mattermost(connection, state, () => new Response('private API response', {status: 401}));
  await assert.rejects(api.exchangeDesktopToken(handoffToken), (error) => {
    assert.match(error.message, /callback may have expired or already been used/);
    assert.match(error.message, /npm run login again and use the new sign-in URL/);
    assert.doesNotMatch(error.message, /private API response/);
    return true;
  });
});
