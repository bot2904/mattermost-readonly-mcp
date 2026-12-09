import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {LoginState} from '../src/auth.js';

function connectionFor(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'mattermost-auth-test-'));
  t.after(() => rmSync(stateDir, {recursive: true, force: true}));
  return {stateDir, origin: 'https://mattermost.example.test'};
}

function callbackFor(loginUrl) {
  const callback = new URL('/login/desktop', loginUrl);
  callback.searchParams.set('client_token', new URL(loginUrl).searchParams.get('desktop_token'));
  callback.searchParams.set('server_token', 'x'.repeat(64));
  return callback.href;
}

async function beginDuringPendingRead(t, connection, state, callback = '') {
  const release = join(connection.stateDir, 'release');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import {existsSync} from 'node:fs';
    import {LoginState} from ${JSON.stringify(new URL('../src/auth.js', import.meta.url).href)};
    const [connection, release, callback] = process.argv.slice(1);
    const state = new LoginState(JSON.parse(connection), () => 0);
    const pending = state.pending.bind(state);
    state.pending = () => {
      const snapshot = pending();
      console.log('pending read');
      const sleep = new Int32Array(new SharedArrayBuffer(4));
      const deadline = performance.now() + 5000;
      while (!existsSync(release)) {
        if (performance.now() >= deadline) throw new Error('Pending read was not released');
        Atomics.wait(sleep, 0, 0, 5);
      }
      return snapshot;
    };
    if (callback) await state.complete(callback, async () => 'saved-session');
    else console.log(state.begin());
  `, JSON.stringify(connection), release, callback], {stdio: ['ignore', 'pipe', 'inherit']});
  t.after(() => { child.kill(); });
  const closed = once(child, 'close');
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, 'pending read');

  // Resume the child's transition when begin blocks on the lock. Without the
  // lock, begin finishes its competing write before the child can resume.
  const resume = () => writeFileSync(release, '');
  const wait = Atomics.wait;
  const mocked = t.mock.method(Atomics, 'wait', (...args) => {
    resume();
    return wait(...args);
  });
  let url;
  try {
    url = state.begin();
  } finally {
    mocked.mock.restore();
    resume();
  }
  const childUrl = (await lines.next()).value;
  assert.deepEqual(await closed, [0, null]);
  return {url, childUrl};
}

test('concurrent begins reuse the same pending login URL', async (t) => {
  const connection = connectionFor(t);
  const state = new LoginState(connection, () => 0);
  const {url, childUrl} = await beginDuringPendingRead(t, connection, state);
  assert.equal(childUrl, url);
  assert.equal(state.begin(), url);
});

test('completing a challenge does not consume a concurrent renewal', async (t) => {
  const connection = connectionFor(t);
  const state = new LoginState(connection, () => 0);
  const original = state.begin();
  const renewing = new LoginState(connection, () => 16 * 60_000);
  const {url} = await beginDuringPendingRead(t, connection, renewing, callbackFor(original));
  assert.equal(state.session(), 'saved-session');
  assert.notEqual(url, original);
  assert.equal(renewing.pending()?.clientToken, new URL(url).searchParams.get('desktop_token'));
});

test('an older exchange cannot overwrite a newer session', async (t) => {
  const connection = connectionFor(t);
  const older = new LoginState(connection);
  const newer = new LoginState(connection);
  const {promise, resolve} = Promise.withResolvers();
  const olderCompletion = older.complete(callbackFor(older.begin()), () => promise);

  await newer.complete(callbackFor(newer.begin()), async () => 'newer-session');
  resolve('older-session');

  await assert.rejects(olderCompletion, /superseded/);
  assert.equal(older.session(), 'newer-session');
});
