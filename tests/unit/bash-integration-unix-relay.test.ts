import { describe, it, expect } from 'vitest';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

/**
 * A shell in a Linux container reaches wmux through a `wmux bridge --unix`
 * socket mounted into it: WMUX_PIPE names that socket and WMUX_REMOTE is unset.
 * The report relay used to key on WMUX_REMOTE alone, so such a pane fell through
 * to the native route, which needs a Windows runtime, and reported nothing:
 * no cwd, no branch and no session-restore command.
 */

const SH = path.join(__dirname, '..', '..', 'src', 'shell-integration', 'wmux-bash-integration.sh');

describe.skipIf(process.platform === 'win32')('reports from a container reach a Unix socket bridge', () => {
  /** Runs one `_wmux_report` with a stub `wmux` on PATH; returns what the stub was called with. */
  async function relayedCalls(
    env: Record<string, string>,
    opts: { socket: boolean; setup?: string[] },
  ): Promise<string[]> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-relay-'));
    const calls = path.join(dir, 'calls');
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'wmux'), `#!/bin/sh\necho "$*" >> '${calls}'\n`, { mode: 0o755 });
    const sock = path.join(dir, 'wmux.sock');
    const server = net.createServer();
    if (opts.socket) await new Promise<void>((resolve) => server.listen(sock, resolve));
    try {
      const run = [
        ...(opts.setup ?? []),
        `source '${SH}'`,
        'trap - DEBUG',
        '_wmux_report "report_startup_command surf cd /work"',
        // The relay is backgrounded; wait for the stub rather than sleeping a fixed time.
        `for i in $(seq 1 50); do [ -s '${calls}' ] && break; sleep 0.1; done`,
      ].join('\n');
      execFileSync('bash', ['-c', run], {
        env: {
          PATH: `${path.join(dir, 'bin')}:${process.env.PATH ?? ''}`,
          HOME: dir,
          ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace('<sock>', sock)])),
        },
        stdio: 'ignore',
      });
      return fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : [];
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('relays through `wmux raw-v1` when WMUX_PIPE is a Unix socket and WMUX_REMOTE is unset', async () => {
    const calls = await relayedCalls({ WMUX_PIPE: '<sock>', WMUX_PIPE_TOKEN: 'tok' }, { socket: true });
    expect(calls).toEqual(['raw-v1 report_startup_command surf cd /work']);
  });

  it('still relays when only WMUX_REMOTE is set', async () => {
    const calls = await relayedCalls({ WMUX_REMOTE: '127.0.0.1:9787' }, { socket: false });
    expect(calls).toEqual(['raw-v1 report_startup_command surf cd /work']);
  });

  it('keeps a named-pipe WMUX_PIPE on the native route', async () => {
    const calls = await relayedCalls({ WMUX_PIPE: '\\\\.\\pipe\\wmux' }, { socket: false });
    expect(calls).toEqual([]);
  });

  it('never relays over a Unix socket from a Windows bash, even when WMUX_PIPE names a socket', async () => {
    // Git Bash and Cygwin set _wmux_windows; their WMUX_PIPE is the host's named pipe.
    const calls = await relayedCalls(
      { WMUX_PIPE: '<sock>' },
      { socket: true, setup: ['OSTYPE=msys', 'WMUX_NODE=/nonexistent'] },
    );
    expect(calls).toEqual([]);
  });

  it('does not relay when WMUX_PIPE is a path that is not a socket', async () => {
    const calls = await relayedCalls({ WMUX_PIPE: '/nonexistent/wmux.sock' }, { socket: false });
    expect(calls).toEqual([]);
  });
});
