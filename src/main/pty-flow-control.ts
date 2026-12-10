/**
 * Back pressure between a PTY and the window that parses its output (#484).
 *
 * Without it, a window that falls behind keeps receiving: every pane's batches
 * queue up in the renderer, and the backlog only grows while 20+ agents stream.
 * Anything else that needs the window thread — a keystroke echo, `wmux
 * read-screen`, `list-workspaces` through `executeJavaScript` — waits behind
 * all of it, which is the multi-second freeze in #484 while `ping` (main only)
 * keeps answering.
 *
 * The scheme is VS Code's: main counts the characters it has sent for a
 * surface, the renderer acknowledges what xterm has PARSED (in `ACK_CHUNK`
 * batches, so acks cost one IPC per few KB, not one per write), and the PTY's
 * read side is paused while more than `HIGH_WATERMARK` is unacknowledged,
 * then resumed below `LOW_WATERMARK`. A paused PTY just leaves its output in
 * the pipe, so the child process blocks on its next write: nothing is lost,
 * and the renderer's backlog stays bounded to about one high watermark per pane.
 *
 * Two rules keep a PTY from ever being stuck paused:
 *
 * - **Engaged only by an ack.** Until the window has acknowledged once, it has
 *   not shown that it acks at all (an older renderer, a terminal that never
 *   mounted), so nothing is ever paused for it.
 * - **A stall releases.** Paused with no ack for `STALL_MS` means the consumer
 *   is gone or frozen, not slow: resume and forget the debt. A slow window
 *   still acks, and stays paced.
 *
 * Pure state plus injected timers and pty calls, so the tests drive it directly.
 */

/** Pause the PTY above this many unacknowledged characters. */
export const HIGH_WATERMARK = 100_000;
/** Resume it once the backlog is back under this. */
export const LOW_WATERMARK = 5_000;
/**
 * The renderer acks in chunks of at least this many characters. Kept equal to
 * LOW_WATERMARK: what the renderer has parsed but not yet acked is then always
 * below the resume threshold, so a finished backlog always resumes.
 */
export const ACK_CHUNK = 5_000;
/** Paused this long with no ack at all → the consumer is gone; resume. */
export const STALL_MS = 2_000;

export interface FlowControlDeps {
  pause(): void;
  resume(): void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export interface PtyFlowControl {
  /** Characters just sent to the renderer. */
  sent(chars: number): void;
  /** Characters the renderer reports parsed. */
  ack(chars: number): void;
  /** Whether the PTY's output is currently held. */
  readonly paused: boolean;
  /** Resume if paused, and stop pacing for good (PTY exit, window gone). */
  dispose(): void;
}

export function createPtyFlowControl(deps: FlowControlDeps): PtyFlowControl {
  let unacked = 0;
  let engaged = false;
  let paused = false;
  let disposed = false;
  let stallTimer: unknown = null;

  const clearStall = () => {
    if (stallTimer !== null) {
      deps.clearTimer(stallTimer);
      stallTimer = null;
    }
  };

  const armStall = () => {
    clearStall();
    stallTimer = deps.setTimer(() => {
      stallTimer = null;
      if (!paused || disposed) return;
      // No ack in STALL_MS: forget the debt rather than hold the PTY on a
      // consumer that may never answer. The next HIGH_WATERMARK of output
      // pauses it again if the window is merely very slow.
      unacked = 0;
      doResume();
    }, STALL_MS);
  };

  const doPause = () => {
    if (paused) return;
    paused = true;
    try { deps.pause(); } catch { /* exited between checks */ }
    armStall();
  };

  const doResume = () => {
    clearStall();
    if (!paused) return;
    paused = false;
    try { deps.resume(); } catch { /* exited between checks */ }
  };

  return {
    sent(chars: number): void {
      if (disposed || !Number.isFinite(chars) || chars <= 0) return;
      unacked += chars;
      if (engaged && unacked > HIGH_WATERMARK) doPause();
    },
    ack(chars: number): void {
      if (disposed || !Number.isFinite(chars) || chars <= 0) return;
      engaged = true;
      unacked = Math.max(0, unacked - chars);
      if (!paused) return;
      if (unacked < LOW_WATERMARK) doResume();
      else armStall(); // progress: restart the stall clock
    },
    get paused() {
      return paused;
    },
    dispose(): void {
      if (disposed) return;
      doResume();
      disposed = true;
    },
  };
}
