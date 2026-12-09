import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {LoginState} from '../src/auth.js';
import {createHttpServer, loadHttpConfig} from '../src/http.js';

const token = 'a'.repeat(64);
const channelId = 'c'.repeat(26);
const auth = {Authorization: `Bearer ${token}`};
const rpcHeaders = {...auth, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json'};
const call = (id, method, params) => JSON.stringify({jsonrpc: '2.0', id, method, params});

async function start(t, fetchImpl, connection = {origin: 'https://mattermost.example.test', token: 'upstream-token', stateDir: '/unused-for-this-test'}) {
  const config = loadHttpConfig({MCP_AUTH_TOKEN: token, MCP_ALLOWED_ORIGINS: 'https://mcp.example.test'});
  const server = createHttpServer(config, {
    connection,
    channels: new Map([[channelId, 'Test channel']]),
    fetchImpl,
  });
  server.listen(0, config.host);
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const authority = `127.0.0.1:${server.address().port}`;
  config.allowedHosts.add(authority);
  return `http://${authority}`;
}

test('HTTP defaults to loopback and requires a distinct bearer token', () => {
  assert.throws(() => loadHttpConfig({}), /MCP_AUTH_TOKEN/);
  assert.throws(() => loadHttpConfig({MCP_AUTH_TOKEN: 'short'}), /MCP_AUTH_TOKEN/);
  assert.throws(() => loadHttpConfig({MCP_AUTH_TOKEN: token, MM_TOKEN: token}), /must not be the same/);
  const config = loadHttpConfig({MCP_AUTH_TOKEN: token, MCP_ALLOWED_HOSTS: 'MCP.Example.test:443'});
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3000);
  assert.ok(config.allowedHosts.has('mcp.example.test:443'));
  assert.ok(config.allowedHosts.has('127.0.0.1:3000'));
  for (const override of [
    {MCP_HOST: 'localhost'}, {MCP_PORT: '0'}, {MCP_PORT: '65536'},
    {MCP_ALLOWED_HOSTS: 'https://mcp.example.test'}, {MCP_ALLOWED_ORIGINS: '*'},
  ]) assert.throws(() => loadHttpConfig({MCP_AUTH_TOKEN: token, ...override}), /MCP_/);
});

test('HTTP rejects unauthenticated, wrong-host, wrong-origin and oversized requests', async (t) => {
  const url = await start(t, () => assert.fail('Unexpected upstream request'));
  const path = `${url}/mcp`;
  const post = (headers) => fetch(path, {method: 'POST', headers, body: call(1, 'tools/list')});
  const unauthorized = await post({});
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('www-authenticate'), /^Bearer /);
  assert.equal((await post({...rpcHeaders, Authorization: `Bearer ${'b'.repeat(64)}`})).status, 401);
  const wrongHostStatus = await new Promise((resolve, reject) => {
    const req = request(path, {method: 'POST', headers: {...rpcHeaders, Host: 'wrong.example.test'}}, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once('error', reject);
    req.end(call(1, 'tools/list'));
  });
  assert.equal(wrongHostStatus, 403);
  assert.equal((await post({...rpcHeaders, Origin: 'https://wrong.example.test'})).status, 403);
  assert.equal((await post({...rpcHeaders, Origin: 'null'})).status, 403);
  assert.equal((await fetch(path, {headers: auth})).status, 405);
  assert.equal((await fetch(path, {method: 'DELETE', headers: auth})).status, 405);
  assert.equal((await fetch(`${url}/healthz`)).status, 204);
  assert.equal((await fetch(`${url}/other`)).status, 404);
  const large = await fetch(path, {method: 'POST', headers: rpcHeaders, body: call(2, 'tools/list', {large: 'x'.repeat(66_000)})});
  assert.equal(large.status, 413);
});

test('authenticated POST streams SSE without issuing a session ID', async (t) => {
  const url = await start(t, () => assert.fail('Unexpected upstream request'));
  const response = await fetch(`${url}/mcp`, {
    method: 'POST', headers: {...rpcHeaders, Origin: 'https://mcp.example.test'}, body: call(1, 'tools/list'),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(response.headers.get('mcp-session-id'), null);
  assert.match(await response.text(), /^event: message\r?\ndata: .*"name":"read_channel"/m);
});

test('SDK client initializes, discovers tools, and reads through the HTTP endpoint', async (t) => {
  const requests = [];
  const url = await start(t, (url, opts) => {
    requests.push(url.href);
    assert.equal(opts.headers.Authorization, 'Bearer upstream-token');
    return Response.json({id: 'ignored'});
  });
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {requestInit: {headers: auth}});
  const client = new Client({name: 'http-test-client', version: '1.0.0'});
  t.after(() => client.close());
  await client.connect(transport);
  const {tools} = await client.listTools();
  assert.deepEqual(tools.map(({name}) => name).sort(), ['list_channels', 'read_channel', 'read_thread']);
  const result = await client.callTool({name: 'list_channels'});
  assert.deepEqual(JSON.parse(result.content[0].text), {channels: [{channel_id: channelId, label: 'Test channel'}]});
  assert.deepEqual(requests, ['https://mattermost.example.test/api/v4/users/me']);
});

test('upstream session expiry is a tool error over HTTP and the same client can retry after renewal', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mattermost-http-test-'));
  t.after(() => rmSync(stateDir, {recursive: true, force: true}));
  const connection = {origin: 'https://mattermost.example.test', token: null, stateDir};
  const login = new LoginState(connection);
  async function saveSession(token) {
    const url = new URL('/login/desktop', connection.origin);
    url.searchParams.set('client_token', new URL(login.begin()).searchParams.get('desktop_token'));
    url.searchParams.set('server_token', 'x'.repeat(64));
    await login.complete(url.href, async () => token);
  }
  await saveSession('old-session');
  const url = await start(t, (_url, {headers}) => {
    if (headers.Authorization === 'Bearer old-session') return new Response('upstream details', {status: 401});
    assert.equal(headers.Authorization, 'Bearer renewed-session');
    return Response.json({id: 'ignored'});
  }, connection);
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {requestInit: {headers: auth}});
  const client = new Client({name: 'http-renewal-test', version: '1.0.0'});
  t.after(() => client.close());
  await client.connect(transport);
  const result = await client.callTool({name: 'list_channels'});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /expired or been revoked/);
  assert.match(result.content[0].text, /not an MCP client authentication error/);
  assert.ok(result.content[0].text.includes(login.begin()));
  assert.doesNotMatch(result.content[0].text, /old-session|upstream details/);
  await saveSession('renewed-session');
  const retried = await client.callTool({name: 'list_channels'});
  assert.deepEqual(JSON.parse(retried.content[0].text), {channels: [{channel_id: channelId, label: 'Test channel'}]});
});
