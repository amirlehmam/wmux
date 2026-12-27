import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

/**
 * Which hooks report `CLAUDE_CONFIG_DIR` with the session id, run against the
 * real compiled resources/cli/wmux-hook.js. The pipe transport is the only one
 * that may carry it; the TCP remote one speaks for another machine.
 *
 * The child's env is built from scratch: a developer who runs several Claude
 * profiles has CLAUDE_CONFIG_DIR set, and it must not leak into these cases.
 */

const HOOK_SCRIPT = path.resolve(__dirname, '../../resources/cli/wmux-hook.js');
const SESSION_ID = '0f8e6b0c-3c1a-4a5e-9b7d-2a1c3e4f5a6b';
const CONFIG_DIR = 'C:\\Users\\dev\\.claude-work';

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  if (cleanup) await cleanup();
  cleanup = undefined;
});

async function send(
  transport: 'pipe' | 'remote',
  env: Record<string, string>,
  args: string[] = [],
): Promise<any> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-hook-dir-'));
  let deliver: (frame: any) => void;
  const frame = new Promise<any>((r) => { deliver = r; });
  const server = net.createServer((socket) => {
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString();
      if (!data.includes('\n')) return;
      deliver(JSON.parse(data.trim()));
      socket.write(JSON.stringify({ id: 1, result: { accepted: true } }) + '\n');
    });
  });
  cleanup = async () => {
    await new Promise<void>((done) => server.close(() => done()));
    fs.rmSync(dir, { recursive: true, force: true });
  };

  let transportEnv: Record<string, string>;
  if (transport === 'pipe') {
    const pipe = process.platform === 'win32'
      ? `\\\\.\\pipe\\wmux-hook-dir-test-${process.pid}-${Date.now()}`
      : path.join(dir, 'pipe.sock');
    await new Promise<void>((ready) => server.listen(pipe, ready));
    transportEnv = { WMUX: '1', WMUX_PIPE: pipe };
  } else {
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    const { port } = server.address() as net.AddressInfo;
    transportEnv = { WMUX_REMOTE: `127.0.0.1:${port}`, WMUX_REMOTE_TOKEN: 't' };
  }

  const child = spawn(process.execPath, [HOOK_SCRIPT, '--event', 'SessionStart', ...args], {
    env: { PATH: process.env.PATH, WMUX_SURFACE_ID: 'surf-dir', ...transportEnv, ...env },
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 15000,
  });
  child.stdin!.end(JSON.stringify({ session_id: SESSION_ID, hook_event_name: 'SessionStart' }));
  return (await frame).params;
}

describe('wmux-hook.js and CLAUDE_CONFIG_DIR', () => {
  it('reports the dir with the session id over the pipe', async () => {
    const params = await send('pipe', { CLAUDE_CONFIG_DIR: CONFIG_DIR });
    expect(params.sessionId).toBe(SESSION_ID);
    expect(params.configDir).toBe(CONFIG_DIR);
  });

  it.each<[string, Record<string, string>, string[]]>([
    ['the variable is unset', {}, []],
    ['the variable is empty', { CLAUDE_CONFIG_DIR: '' }, []],
    ['Qwen fired it', { CLAUDE_CONFIG_DIR: CONFIG_DIR }, ['--provider', 'qwen']],
    ['Grok fired it', { CLAUDE_CONFIG_DIR: CONFIG_DIR, GROK_HOOK_EVENT: 'SessionStart' }, []],
    ['the session is in WSL', { CLAUDE_CONFIG_DIR: CONFIG_DIR }, ['--host', 'wsl']],
  ])('sends no dir when %s', async (_case, env, args) => {
    const params = await send('pipe', env, args);
    expect(params.event).toBe('SessionStart');
    expect(params).not.toHaveProperty('configDir');
  });

  it('sends no dir over the remote bridge', async () => {
    const params = await send('remote', { CLAUDE_CONFIG_DIR: CONFIG_DIR });
    expect(params.sessionId).toBe(SESSION_ID);
    expect(params).not.toHaveProperty('configDir');
  });
});
