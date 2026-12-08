/**
 * Stop xterm drawing a terminal nobody can see.
 *
 * Every terminal stays mounted while its tab or workspace is hidden, and a
 * hidden one still receives and parses all of its PTY output, which is what
 * keeps `read-screen` and the scrollback complete. Drawing that output is a
 * separate cost, and xterm decides it alone: its RenderService pauses only
 * when an IntersectionObserver reports the screen element off the viewport.
 *
 * `visibility: hidden` (how a background tab and an inactive workspace are
 * hidden, `PaneWrapper.tsx` and `App.tsx`) leaves the element where it was,
 * inside the window, so the observer keeps reporting it as intersecting and
 * xterm keeps rebuilding rows for every chunk of output. With many panes that
 * is most of the window's idle CPU. A parked terminal already sat off screen
 * (`terminal-keepalive.ts`) and was the only kind that paused.
 *
 * The class translates the host off screen while it is hidden. A transform
 * changes neither layout nor the size FitAddon measures, so the PTY keeps its
 * rows and columns. xterm marks a paused terminal for a full refresh and
 * repaints it when the observer reports it back in view.
 */
export const RENDER_PAUSED_CLASS = 'terminal-pane__container--render-paused';

export function setTerminalRenderPaused(
  host: { classList: Pick<DOMTokenList, 'toggle'> } | null | undefined,
  paused: boolean,
): void {
  host?.classList.toggle(RENDER_PAUSED_CLASS, paused);
}
