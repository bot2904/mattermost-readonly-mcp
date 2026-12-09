import {createHash, timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {createServer as createNodeServer} from 'node:http';
import {isIP} from 'node:net';
import {pathToFileURL} from 'node:url';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {loadChannels, loadConnection} from './config.js';
import {createServer} from './server.js';

const digest = (value) => createHash('sha256').update(value).digest();
const splitList = (value) => (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);

export function loadHttpConfig(env = process.env) {
  const host = env.MCP_HOST ?? '127.0.0.1';
  if (!isIP(host)) throw new Error('MCP_HOST must be an IPv4 or IPv6 bind address.');
  const portText = env.MCP_PORT ?? '3000';
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) throw new Error('MCP_PORT must be between 1 and 65535.');

  const token = env.MCP_AUTH_TOKEN ?? '';
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
    throw new Error('Set MCP_AUTH_TOKEN to a separate, random bearer token (for example, generate one with openssl rand -hex 32).');
  }
  if (token === env.MM_TOKEN?.trim()) throw new Error('MCP_AUTH_TOKEN must not be the same as MM_TOKEN.');

  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  for (const authority of splitList(env.MCP_ALLOWED_HOSTS)) {
    const normalized = authority.toLowerCase();
    if (!/^(?:[a-z0-9][a-z0-9.-]*|\[[a-f0-9:.]+\])(?::\d{1,5})?$/.test(normalized)) {
      throw new Error('MCP_ALLOWED_HOSTS must contain only hostnames or IP addresses, with optional ports.');
    }
    allowedHosts.add(normalized);
  }

  const allowedOrigins = new Set();
  for (const origin of splitList(env.MCP_ALLOWED_ORIGINS)) {
    let url;
    try { url = new URL(origin); } catch { /* validated below */ }
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.origin !== origin) {
      throw new Error('MCP_ALLOWED_ORIGINS must contain exact HTTP(S) origins without a trailing slash.');
    }
    allowedOrigins.add(origin);
  }
  return {host, port, allowedHosts, allowedOrigins, tokenDigest: digest(token)};
}

function sendError(res, status, message, headers = {}, code = -32000) {
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers});
  res.end(JSON.stringify({jsonrpc: '2.0', error: {code, message}, id: null}));
}

function validToken(authorization, expectedDigest) {
  const token = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(authorization ?? '')?.[1];
  return token !== undefined && timingSafeEqual(digest(token), expectedDigest);
}

export function createHttpServer(config, serverOptions) {
  const {allowedHosts, allowedOrigins, tokenDigest} = config;
  return createNodeServer({headersTimeout: 10_000, requestTimeout: 20_000, connectionsCheckingInterval: 5000}, async (req, res) => {
    if (!allowedHosts.has(req.headers.host?.toLowerCase())) return sendError(res, 403, 'Host not allowed.');
    if (req.headers.origin !== undefined && !allowedOrigins.has(req.headers.origin)) {
      return sendError(res, 403, 'Origin not allowed.');
    }
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(204, {'Cache-Control': 'no-store'}).end();
      return;
    }
    if (req.url !== '/mcp') return sendError(res, 404, 'Not found.');
    if (!validToken(req.headers.authorization, tokenDigest)) {
      return sendError(res, 401, 'Valid MCP bearer token required.', {'WWW-Authenticate': 'Bearer realm="mattermost-mcp"'});
    }
    if (req.method !== 'POST') return sendError(res, 405, 'Method not allowed.', {Allow: 'POST'});

    try {
      // Each request gets an isolated transport. The SDK streams replies as SSE;
      // no session ID or long-lived GET stream is needed for these tools.
      const server = createServer(serverOptions);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: false,
        maxRequestBodySize: 64 * 1024,
      });
      res.once('close', () => void server.close().catch(() => {}));
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      // Don't log request data, bearer tokens or upstream content.
      console.error('MCP HTTP request failed.');
      if (!res.headersSent) sendError(res, 500, 'Internal server error.', {}, -32603);
      else res.destroy();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = loadHttpConfig();
    const server = createHttpServer(config, {connection: loadConnection(), channels: loadChannels()});
    server.listen(config.port, config.host);
    await once(server, 'listening');
    const authority = isIP(config.host) === 6 ? `[${config.host}]` : config.host;
    console.log(`Mattermost MCP listening at http://${authority}:${config.port}/mcp`);
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      const deadline = setTimeout(() => server.closeAllConnections(), 30_000).unref();
      server.close(() => clearTimeout(deadline));
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } catch (error) {
    console.error(`Mattermost MCP startup failed: ${error.message}`);
    process.exitCode = 1;
  }
}
