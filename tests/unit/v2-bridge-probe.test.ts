import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null } }));
const { needsCallerProbe } = await import('../../src/main/v2-bridge');

/**
 * #484: locating the caller is an executeJavaScript round trip on the same busy
 * renderer thread as the call, so it is skipped whenever it cannot change where
 * the call goes or what it is scoped to.
 */
describe('needsCallerProbe', () => {
  it('skips the probe for a window-wide call with one window', () => {
    expect(needsCallerProbe({}, { caller: 'surf-1' }, 1)).toBe(false);
  });

  it('skips it for a caller-scoped call that names its workspace', () => {
    expect(needsCallerProbe({ callerScoped: true }, { caller: 'surf-1', workspaceId: 'ws-1' }, 1)).toBe(false);
  });

  it('probes when the caller-scoped call needs the caller\'s workspace', () => {
    expect(needsCallerProbe({ callerScoped: true }, { caller: 'surf-1' }, 1)).toBe(true);
    expect(needsCallerProbe({ callerScoped: true }, undefined, 1)).toBe(true);
  });

  it('always probes with several windows, where the caller picks the window', () => {
    expect(needsCallerProbe({}, { caller: 'surf-1' }, 2)).toBe(true);
    expect(needsCallerProbe({ callerScoped: true }, { workspaceId: 'ws-1' }, 3)).toBe(true);
  });

  it('is what runBridge resolves its target through', () => {
    const src = readFileSync(join(__dirname, '../../src/main/v2-bridge.ts'), 'utf8');
    const run = src.slice(src.indexOf('function runBridge'));
    expect(run).toContain('await bridgeTarget(spec, params)');
    expect(run).not.toContain('await targetForCaller(');
  });
});
