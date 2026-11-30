import { describe, expect, it, vi } from 'vitest';

// Review of #480: ensure and remove were fired without awaiting either, so a
// Status hooks toggle switched off mid-install let the install finish after the
// removal. syncHermesPlugin chains them so the last request runs last.

const { log, gates, step } = vi.hoisted(() => {
  const log: string[] = [];
  const gates: Array<() => void> = [];
  // A step that starts now and ends when the test opens its gate.
  function gatedRun(name: string): Promise<void> {
    log.push(`${name}:start`);
    let open!: () => void;
    const done = new Promise<void>((resolve) => { open = resolve; });
    gates.push(() => { log.push(`${name}:end`); open(); });
    return done;
  }
  const step = (name: string) => () => gatedRun(name);
  return { log, gates, step };
});

vi.mock('../../src/main/hermes-context', () => ({
  ensureHermesPlugin: vi.fn(step('ensure')),
  removeHermesPlugin: vi.fn(step('remove')),
}));

import { syncHermesPlugin } from '../../src/main/agent-integration';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('syncHermesPlugin', () => {
  it('starts a removal only after the install in flight has finished', async () => {
    const first = syncHermesPlugin(true);
    const second = syncHermesPlugin(false);
    await flush();
    expect(log).toEqual(['ensure:start']);

    gates.shift()!();
    await first;
    await flush();
    expect(log).toEqual(['ensure:start', 'ensure:end', 'remove:start']);

    gates.shift()!();
    await second;
    expect(log.at(-1)).toBe('remove:end');
  });

  it('keeps the chain alive after a failure', async () => {
    const { ensureHermesPlugin } = await import('../../src/main/hermes-context');
    vi.mocked(ensureHermesPlugin).mockRejectedValueOnce(new Error('boom'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    log.length = 0;

    await syncHermesPlugin(true);
    const next = syncHermesPlugin(false);
    await flush();
    gates.shift()!();
    await next;

    expect(log).toEqual(['remove:start', 'remove:end']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
