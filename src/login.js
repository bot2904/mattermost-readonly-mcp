import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {LoginState} from './auth.js';
import {loadConnection} from './config.js';
import {Mattermost} from './mattermost.js';

async function readHidden() {
  const muted = new Writable({write(_chunk, _encoding, done) { done(); }});
  const rl = createInterface({input: process.stdin, output: muted, terminal: true, historySize: 0});
  process.stderr.write('Paste the full HTTPS callback URL here (input hidden), then press Enter: ');
  try {
    return await new Promise((resolve, reject) => {
      rl.once('close', () => reject(new Error('Login cancelled.')));
      rl.once('SIGINT', () => rl.close());
      rl.question('', resolve);
    });
  } finally {
    rl.close();
    process.stderr.write('\n');
  }
}

try {
  if (!process.stdin.isTTY) throw new Error('Run this command in an interactive local terminal.');
  if (process.argv.length > 2) throw new Error('Do not pass the callback on the command line; use the hidden prompt.');
  const connection = loadConnection();
  if (connection.token) throw new Error('MM_TOKEN is set. Unset it in both the terminal and MCP configuration to use SAML.');
  const state = new LoginState(connection);
  const mattermost = new Mattermost(connection, state);
  console.error(`Open this URL in your browser:\n${state.begin()}\n`);
  console.error('Complete your SAML sign-in and any MFA. Dismiss the Open Mattermost dialog and copy the full HTTPS /login/desktop address from the browser address bar.');
  await state.complete(await readHidden(), (token) => mattermost.exchangeDesktopToken(token));
  console.error('Mattermost session saved. Retry your MCP tool call.');
} catch (error) {
  // The flow never prints the callback or the session; avoid raw filesystem errors too.
  console.error(`Login failed: ${error.code ? 'Check local login state permissions, then try again.' : error.message}`);
  process.exitCode = 1;
}
