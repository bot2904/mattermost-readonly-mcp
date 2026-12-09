import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const challengeTimeoutMs = 15 * 60 * 1000;
const pendingLockWaitMs = 1000;
const lockSleep = new Int32Array(new SharedArrayBuffer(4));
const clientTokenPattern = /^[a-f0-9]{64}$/;
const serverTokenPattern = /^[A-Za-z0-9]{64}$/;
const sessionTokenPattern = /^[A-Za-z0-9._~+/-]+=*$/;

export class LoginState {
  constructor({origin, stateDir}, now = Date.now) {
    this.origin = origin;
    this.now = now;
    this.dir = join(stateDir, createHash('sha256').update(origin).digest('hex'));
  }

  checkPrivate(path, isDirectory) {
    const stat = lstatSync(path);
    if (!(isDirectory ? stat.isDirectory() : stat.isFile()) ||
        (process.platform !== 'win32' && ((stat.mode & 0o077) || stat.uid !== process.getuid()))) {
      throw new Error('Mattermost login state must be private and owned by the current user.');
    }
  }

  read(name) {
    const path = join(this.dir, name);
    try {
      this.checkPrivate(this.dir, true);
      this.checkPrivate(path, false);
      return readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  write(name, value) {
    mkdirSync(this.dir, {recursive: true, mode: 0o700});
    this.checkPrivate(this.dir, true);
    const tmp = mkdtempSync(join(this.dir, '.write-'));
    try {
      const file = join(tmp, 'state');
      writeFileSync(file, value, {mode: 0o600, flag: 'wx'});
      renameSync(file, join(this.dir, name));
    } finally {
      rmSync(tmp, {recursive: true, force: true});
    }
  }

  pending() {
    const raw = this.read('pending.json');
    if (!raw) return null;
    const value = JSON.parse(raw);
    return value && typeof value.clientToken === 'string' && clientTokenPattern.test(value.clientToken) &&
      Number.isFinite(value.expiresAt) && value.expiresAt > this.now() ? value : null;
  }

  #withPendingLock(action) {
    mkdirSync(this.dir, {recursive: true, mode: 0o700});
    this.checkPrivate(this.dir, true);
    const lock = join(this.dir, '.pending-lock');
    const deadline = performance.now() + pendingLockWaitMs;
    for (;;) {
      try {
        mkdirSync(lock, {mode: 0o700});
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const remaining = deadline - performance.now();
        // Never steal a lock: a slow owner could still be changing the challenge.
        if (remaining <= 0) {
          throw new Error('Mattermost login state is busy. Retry shortly. If it stays locked, stop the server and ' +
            'login commands using this state before removing .pending-lock from the origin state directory.');
        }
        Atomics.wait(lockSleep, 0, 0, Math.min(10, remaining));
      }
    }
    try {
      return action();
    } finally {
      rmdirSync(lock);
    }
  }

  begin() {
    const pending = this.#withPendingLock(() => {
      const existing = this.pending();
      if (existing) return existing;
      const fresh = {clientToken: randomBytes(32).toString('hex'), expiresAt: this.now() + challengeTimeoutMs};
      this.write('pending.json', JSON.stringify(fresh));
      return fresh;
    });
    const url = new URL('/login/sso/saml', this.origin);
    url.searchParams.set('desktop_token', pending.clientToken);
    return url.href;
  }

  session() {
    const token = this.read('session');
    if (token && !sessionTokenPattern.test(token)) throw new Error('Invalid local Mattermost session.');
    return token;
  }

  async complete(callback, exchange) {
    const {serverToken, generation} = this.#withPendingLock(() => {
      const pending = this.pending();
      if (!pending) throw new Error('No current login request. Start again with npm run login.');
      const token = parseCallback(callback, this.origin, pending.clientToken);
      // Consume the challenge and atomically record which exchange is newest.
      renameSync(join(this.dir, 'pending.json'), join(this.dir, 'consumed.json'));
      return {serverToken: token, generation: pending.clientToken};
    });
    const session = await exchange(serverToken);
    if (typeof session !== 'string' || !sessionTokenPattern.test(session)) {
      throw new Error('Mattermost did not return a usable session token.');
    }
    this.#withPendingLock(() => {
      const latest = JSON.parse(this.read('consumed.json') ?? 'null');
      if (latest?.clientToken !== generation) {
        throw new Error('This login attempt was superseded by a newer one. If you still need to sign in, run npm run login again.');
      }
      this.write('session', session);
    });
  }
}

export function parseCallback(value, origin, expectedClientToken) {
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('Paste the complete HTTPS callback address from your browser.');
  }
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password || url.pathname !== '/login/desktop' || url.hash) {
    throw new Error('This is not a desktop login callback for the configured Mattermost server.');
  }
  const serverTokens = url.searchParams.getAll('server_token');
  const clientTokens = url.searchParams.getAll('client_token');
  if (serverTokens.length !== 1 || clientTokens.length !== 1 || !serverTokenPattern.test(serverTokens[0]) ||
      !clientTokenPattern.test(clientTokens[0])) {
    throw new Error('The desktop callback does not contain a valid login handoff.');
  }
  if (!timingSafeEqual(Buffer.from(clientTokens[0]), Buffer.from(expectedClientToken))) {
    throw new Error('The callback does not match this login request. Open the most recent sign-in URL.');
  }
  return serverTokens[0];
}

export const loginInstructions = (reason, url) => [
  reason,
  'This is a Mattermost sign-in issue, not an MCP client authentication error. All clients share the Mattermost session; ask the server operator to sign in again.',
  '1. Run npm run login on the MCP host as the service user, with the same MM_URL and MM_STATE_DIR as the server. In Docker, run docker exec -it <container> npm run login.',
  `2. Open this SAML sign-in URL (or the latest URL printed by the login command): ${url}`,
  '3. Complete SAML sign-in and any MFA. Dismiss the Open Mattermost dialog, then copy the full HTTPS /login/desktop address and paste it at the hidden terminal prompt. Never paste the callback into chat, an MCP tool, or a command argument.',
  '4. When the login command says the session is saved, retry the tool call. No MCP restart is needed.',
].join('\n');
