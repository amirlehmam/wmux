/**
 * A terminal that was following its output when it was hidden is still
 * following it when it is shown again.
 *
 * A hidden terminal keeps parsing its PTY output, so the follow itself should
 * survive a hide on its own: xterm moves the viewport with every new line until
 * something has scrolled it away (`BufferService.isUserScrolling`). But while it
 * is hidden xterm stops drawing it (utils/terminal-render-pause.ts), and
 * xterm 6's RenderService defers a renderer resize for as long as it is paused
 * (`_pausedResizeTask`). A hidden pane still gets laid out, so a window or
 * split change that makes it SHORTER resizes the buffer while the viewport
 * still measures the old, taller canvas. The next line of output asks the
 * scroll area for `ydisp * cellHeight`, the stale height clamps it a few rows
 * short, and Viewport reads its own clamp as a scroll: `scrollLines(-n)`, which
 * sets `isUserScrolling`. From then on the pane holds a stale screen, and the
 * user switches back to it scrolled up from the latest output.
 *
 * Nobody can scroll a terminal they cannot see, so whatever moved the viewport
 * of a hidden pane was not the user. Recording "was it following?" at the
 * moment it is hidden, and putting it back at the bottom on show if so, repairs
 * that and anything else that drifts it while hidden, and leaves a pane the
 * user deliberately scrolled up exactly where they left it.
 */

/** The subset of xterm's `IBuffer` this reads. */
export interface FollowBuffer {
  readonly viewportY: number;
  readonly baseY: number;
}

/** Whether the viewport is at the bottom of the buffer, i.e. following output. */
export function isFollowingOutput(buffer: FollowBuffer): boolean {
  return buffer.viewportY >= buffer.baseY;
}

/**
 * Whether a terminal being shown should be put back at the bottom.
 *
 * `wasFollowing` is what `isFollowingOutput` said when it was hidden, or null
 * when nothing was recorded (it was never hidden). An engaged prompt anchor
 * (utils/prompt-anchor.ts) owns the viewport, so it is left alone.
 */
export function shouldFollowOnReveal(wasFollowing: boolean | null, anchorEngaged: boolean): boolean {
  return wasFollowing === true && !anchorEngaged;
}
