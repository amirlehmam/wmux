/**
 * The native caption buttons (`titleBarOverlay`) against the page zoom (#465).
 *
 * The overlay is sized in window pixels and the titlebar in CSS pixels, so
 * they agree only at 100 % zoom. Zoomed out, the overlay stayed 38 px tall
 * over a titlebar that had shrunk: the buttons hung below the bar and covered
 * the settings button beside them. Measured in a bare Electron window: at 70 %
 * a 38 px overlay is 55 CSS px tall, and one of round(38 * 0.7) is 38 again.
 *
 * Height is fixed here. The buttons' WIDTH does not follow the zoom at all, so
 * the renderer reserves it with `env(titlebar-area-width)` (titlebar.css).
 */
import type { BrowserWindow } from 'electron';

/** `.titlebar`'s height in CSS pixels (titlebar.css). */
export const TITLEBAR_CSS_HEIGHT = 38;

/** The overlay height, in window pixels, that covers the titlebar at `zoom`. */
export function overlayHeightForZoom(zoom: number): number {
  const factor = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return Math.max(1, Math.round(TITLEBAR_CSS_HEIGHT * factor));
}

/** Resize `win`'s caption overlay for its page zoom. `zoom` defaults to the current one. */
export function syncTitleBarOverlay(win: BrowserWindow, zoom?: number): void {
  if (win.isDestroyed()) return;
  try {
    win.setTitleBarOverlay({ height: overlayHeightForZoom(zoom ?? win.webContents.getZoomFactor()) });
  } catch {
    // A frameless (clear transparency) window has no overlay: Electron throws,
    // and the renderer draws its own buttons there, which scale with the page.
  }
}

/**
 * The caption buttons' colours. The window is built with dark ones (the
 * default theme's), and nothing repainted them when the UI theme changed: on
 * the light theme minimise / maximise / close stayed a dark block on a light
 * titlebar. The renderer now sends the titlebar's own colours
 * (useTitleBarOverlayColors).
 */
export interface TitleBarColors {
  color: string;
  symbolColor: string;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** The renderer's payload, validated: two `#rrggbb` strings, or null. */
export function parseTitleBarColors(raw: unknown): TitleBarColors | null {
  if (!raw || typeof raw !== 'object') return null;
  const { color, symbolColor } = raw as { color?: unknown; symbolColor?: unknown };
  if (typeof color !== 'string' || !HEX_COLOR.test(color)) return null;
  if (typeof symbolColor !== 'string' || !HEX_COLOR.test(symbolColor)) return null;
  return { color, symbolColor };
}

/** Repaint `win`'s caption buttons. A frameless or destroyed window is left alone. */
export function applyTitleBarColors(win: BrowserWindow, colors: TitleBarColors): void {
  if (win.isDestroyed()) return;
  try {
    win.setTitleBarOverlay({ color: colors.color, symbolColor: colors.symbolColor });
  } catch {
    // Frameless (clear transparency) windows have no overlay; the renderer
    // draws its own buttons there, which already follow the theme's CSS.
  }
}
