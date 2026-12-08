import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createIdDispatcher } from '../../src/shared/id-dispatcher';

/** #484: one PTY_DATA listener for every terminal, dispatching by surface id. */

function channel() {
  let handler: ((id: string, v: string) => void) | null = null;
  const listen = vi.fn((h: (id: string, v: string) => void) => {
    handler = h;
    return () => { handler = null; };
  });
  return { listen, emit: (id: string, v: string) => handler?.(id, v), attached: () => handler !== null };
}

describe('createIdDispatcher', () => {
  it('attaches one channel listener whatever the number of subscribers', () => {
    const ch = channel();
    const d = createIdDispatcher(ch.listen);
    const offs = Array.from({ length: 25 }, (_, i) => d.subscribe(`surf-${i}`, () => {}));
    expect(ch.listen).toHaveBeenCalledTimes(1);
    offs.forEach((off) => off());
    expect(ch.attached()).toBe(false);
  });

  it('delivers a message only to the subscribers of its id', () => {
    const ch = channel();
    const d = createIdDispatcher(ch.listen);
    const a = vi.fn();
    const b = vi.fn();
    d.subscribe('surf-a', a);
    d.subscribe('surf-b', b);
    ch.emit('surf-a', 'hello');
    expect(a).toHaveBeenCalledWith('hello');
    expect(b).not.toHaveBeenCalled();
    ch.emit('surf-unknown', 'x');
  });

  it('keeps two subscribers of one id apart, and unsubscribing is idempotent', () => {
    const ch = channel();
    const d = createIdDispatcher(ch.listen);
    const first = vi.fn();
    const second = vi.fn();
    const off = d.subscribe('surf-a', first);
    d.subscribe('surf-a', second);
    off();
    off();
    ch.emit('surf-a', 'x');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(ch.attached()).toBe(true);
  });

  it('lets a callback unsubscribe itself without skipping the next one, and survives a throw', () => {
    const ch = channel();
    const d = createIdDispatcher(ch.listen);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const later = vi.fn();
    const off = d.subscribe('surf-a', () => { off(); throw new Error('boom'); });
    d.subscribe('surf-a', later);
    ch.emit('surf-a', 'x');
    expect(later).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('re-attaches after the last subscriber left', () => {
    const ch = channel();
    const d = createIdDispatcher(ch.listen);
    d.subscribe('a', () => {})();
    const cb = vi.fn();
    d.subscribe('a', cb);
    ch.emit('a', 'y');
    expect(cb).toHaveBeenCalledWith('y');
    expect(ch.listen).toHaveBeenCalledTimes(2);
  });

  it('is what the preload uses for PTY data and exit', () => {
    const preload = readFileSync(join(__dirname, '../../src/preload/index.ts'), 'utf8');
    expect(preload).toContain('onData: (id: string, callback: (data: string) => void) => ptyData.subscribe(id, callback)');
    expect(preload).toContain('onExit: (id: string, callback: (code: number) => void) => ptyExit.subscribe(id, callback)');
    expect(preload.match(/ipcRenderer\.on\(IPC_CHANNELS\.PTY_DATA/g)).toHaveLength(1);
  });
});
