import { describe, it, expect, beforeEach } from 'vitest';
import {
  createPtyFlowControl,
  HIGH_WATERMARK,
  LOW_WATERMARK,
  ACK_CHUNK,
  STALL_MS,
  type PtyFlowControl,
} from '../../src/main/pty-flow-control';
import { ACK_CHUNK as RENDERER_ACK_CHUNK, createPtyAcker } from '../../src/renderer/utils/pty-ack';

describe('pty flow control (#484)', () => {
  let calls: string[];
  let timers: Map<number, { fn: () => void; ms: number }>;
  let nextTimer: number;
  let fc: PtyFlowControl;

  const fireTimers = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const t of due) t.fn();
  };

  beforeEach(() => {
    calls = [];
    timers = new Map();
    nextTimer = 1;
    fc = createPtyFlowControl({
      pause: () => calls.push('pause'),
      resume: () => calls.push('resume'),
      setTimer: (fn, ms) => {
        const id = nextTimer++;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimer: (h) => { timers.delete(h as number); },
    });
  });

  it('never pauses for a window that has not acked yet', () => {
    fc.sent(HIGH_WATERMARK * 10);
    expect(fc.paused).toBe(false);
    expect(calls).toEqual([]);
  });

  it('pauses above the high watermark once engaged, and resumes below the low one', () => {
    fc.ack(1); // engaged
    fc.sent(HIGH_WATERMARK);
    expect(fc.paused).toBe(false);
    fc.sent(10);
    expect(fc.paused).toBe(true);
    expect(calls).toEqual(['pause']);

    fc.ack(HIGH_WATERMARK - LOW_WATERMARK); // still at LOW_WATERMARK + 10
    expect(fc.paused).toBe(true);
    fc.ack(11);
    expect(fc.paused).toBe(false);
    expect(calls).toEqual(['pause', 'resume']);
  });

  it('pauses only once however much more arrives', () => {
    fc.ack(1);
    fc.sent(HIGH_WATERMARK + 1);
    fc.sent(50_000);
    expect(calls).toEqual(['pause']);
  });

  it('releases a PTY whose consumer stops acking', () => {
    fc.ack(1);
    fc.sent(HIGH_WATERMARK + 1);
    expect([...timers.values()][0].ms).toBe(STALL_MS);
    fireTimers();
    expect(fc.paused).toBe(false);
    expect(calls).toEqual(['pause', 'resume']);
    // The debt was forgiven: it takes a whole new high watermark to pause again.
    fc.sent(HIGH_WATERMARK);
    expect(fc.paused).toBe(false);
  });

  it('keeps a slow but acking window paced: an ack restarts the stall clock', () => {
    fc.ack(1);
    fc.sent(HIGH_WATERMARK * 2);
    fc.ack(ACK_CHUNK);
    expect(timers.size).toBe(1);
    expect(fc.paused).toBe(true);
  });

  it('dispose resumes a paused PTY and ignores everything after', () => {
    fc.ack(1);
    fc.sent(HIGH_WATERMARK + 1);
    fc.dispose();
    expect(calls).toEqual(['pause', 'resume']);
    expect(timers.size).toBe(0);
    fc.ack(1);
    fc.sent(HIGH_WATERMARK * 2);
    expect(calls).toEqual(['pause', 'resume']);
  });

  it('ignores junk counts', () => {
    fc.ack(1);
    fc.sent(Number.NaN);
    fc.sent(-5);
    fc.ack(Number.POSITIVE_INFINITY);
    fc.sent(HIGH_WATERMARK + 1);
    expect(fc.paused).toBe(true);
  });

  it('a renderer that has parsed everything always resumes: its unacked remainder is under the low watermark', () => {
    expect(RENDERER_ACK_CHUNK).toBe(ACK_CHUNK);
    expect(ACK_CHUNK).toBeLessThanOrEqual(LOW_WATERMARK);

    const acker = createPtyAcker((_id, n) => fc.ack(n));
    fc.ack(1);
    // Odd-sized writes, the way batches really arrive.
    let total = 0;
    const sizes: number[] = [];
    while (total <= HIGH_WATERMARK) {
      const n = 1_337 + (sizes.length % 7) * 911;
      sizes.push(n);
      total += n;
      fc.sent(n);
    }
    expect(fc.paused).toBe(true);
    for (const n of sizes) acker.consumed('s', n);
    expect(fc.paused).toBe(false);
  });
});

describe('renderer acker', () => {
  it('batches per surface into ACK_CHUNK-sized acks', () => {
    const sent: Array<[string, number]> = [];
    const acker = createPtyAcker((id, n) => sent.push([id, n]));
    acker.consumed('a', 3_000);
    acker.consumed('b', 3_000);
    expect(sent).toEqual([]);
    acker.consumed('a', 2_500);
    expect(sent).toEqual([['a', 5_500]]);
    acker.forget('b');
    acker.consumed('b', 3_000);
    expect(sent).toEqual([['a', 5_500]]);
    acker.consumed('b', 0);
    acker.consumed('b', Number.NaN);
    expect(sent).toEqual([['a', 5_500]]);
  });
});
