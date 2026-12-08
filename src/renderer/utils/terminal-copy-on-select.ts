/**
 * Copy on select (#487): releasing the mouse after a selection in a terminal
 * copies it, as Windows Terminal's `copyOnSelect` and PuTTY do. Drag, double-
 * click (word) and triple-click (line) all end in a mouse release, and xterm
 * has made its selection by then (a word or line on mousedown, a drag on each
 * move), so one rule covers the three.
 *
 * The selection stays highlighted, unlike the right-click copy (#336), which
 * clears it: here the copy is a side effect of selecting, and the user may
 * still be reading what they selected.
 *
 * An app with mouse tracking on (vim `mouse=a`, tmux, htop) owns the mouse:
 * xterm makes no selection there unless Shift is held, so only a Shift
 * selection is copied, the same rule as the right-click setting.
 *
 * Pure, because the decision is the part worth pinning and the driver lives in
 * useTerminal, which needs a real xterm to reach.
 */
export function shouldCopyOnSelect(input: {
  /** terminalPrefs.copyOnSelect */
  enabled: boolean;
  /** MouseEvent.button of the release: 0 is the primary button. */
  button: number;
  hasSelection: boolean;
  /** isMouseTracking(surfaceMouseModes.get(surfaceId)) */
  mouseTracking: boolean;
  shiftKey: boolean;
}): boolean {
  if (!input.enabled || input.button !== 0 || !input.hasSelection) return false;
  if (input.mouseTracking && !input.shiftKey) return false;
  return true;
}
