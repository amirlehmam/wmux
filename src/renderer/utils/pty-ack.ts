/**
 * The renderer half of PTY flow control (#484). Main pauses a PTY while too
 * much of its output is unacknowledged; this module tells main how much xterm
 * has parsed. The design notes are in `src/main/pty-flow-control.ts`.
 *
 * Acks are batched per surface into chunks of at least ACK_CHUNK characters,
 * so a pane streaming at full speed costs one IPC per few KB rather than one
 * per write. What is parsed but not yet acked stays below main's resume
 * threshold, so a finished backlog always resumes the PTY.
 *
 * A hidden window acks on RECEIPT instead of after parsing: Chromium throttles
 * a minimized or covered window's timers, and xterm parses behind setTimeout,
 * so pacing a PTY on parse progress there would slow every agent down while
 * wmux sits in the background. Those bytes are parsed the way they always
 * were; only back pressure is skipped, as it was before #484.
 */

/** Must match ACK_CHUNK in src/main/pty-flow-control.ts. */
export const ACK_CHUNK = 5_000;

export interface PtyAcker {
  /** `chars` of `id`'s output are consumed. */
  consumed(id: string, chars: number): void;
  /** Forget a surface's pending count (its PTY is gone). */
  forget(id: string): void;
}

export function createPtyAcker(send: (id: string, chars: number) => void): PtyAcker {
  const pending = new Map<string, number>();
  return {
    consumed(id, chars) {
      if (!Number.isFinite(chars) || chars <= 0) return;
      const total = (pending.get(id) ?? 0) + chars;
      if (total >= ACK_CHUNK) {
        pending.delete(id);
        send(id, total);
      } else {
        pending.set(id, total);
      }
    },
    forget(id) {
      pending.delete(id);
    },
  };
}

let shared: PtyAcker | null = null;

function acker(): PtyAcker {
  shared ??= createPtyAcker((id, chars) => {
    try { window.wmux?.pty?.ack?.(id, chars); } catch { /* preload without ack */ }
  });
  return shared;
}

function windowHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/**
 * Hand `data` to xterm and acknowledge it once parsed (or now, when the window
 * is hidden). `write` is the terminal's own `write(data, callback)`.
 */
export function writeAndAck(
  id: string,
  data: string,
  write: (data: string, callback?: () => void) => void,
): void {
  if (windowHidden()) {
    write(data);
    acker().consumed(id, data.length);
    return;
  }
  write(data, () => acker().consumed(id, data.length));
}

/** Output that will never reach a terminal still counts as consumed. */
export function ackDropped(id: string, chars: number): void {
  acker().consumed(id, chars);
}

export function forgetPtyAck(id: string): void {
  acker().forget(id);
}
