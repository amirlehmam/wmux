import { BrowserWindow, webContents } from 'electron';

/**
 * The browser-pane guest `id` names, when `host` is the window that embeds it.
 * A renderer request that acts on a guest by webContentsId goes through this,
 * so a window can only reach its own panes' pages.
 */
export function hostedGuest(host: Electron.WebContents, id: unknown): Electron.WebContents | null {
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null;
  const guest = webContents.fromId(id);
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== host) return null;
  return guest;
}

/**
 * Each browser-pane guest's last right-click point, from the guest
 * WebContents' own `context-menu` event: the guest's coordinates, which is
 * the space copyImageAt hit-tests in.
 *
 * The menu's Copy image (#439) copies here, as Chrome's own Copy image uses
 * its menu's params, so the renderer sends no coordinates for main to trust.
 * Main's listener runs when the event is emitted, before the <webview>
 * element's copy of it reaches the renderer, so the point is always the open
 * menu's.
 */
const lastContextPoint = new Map<number, { x: number; y: number }>();

/** Call once per webview guest, from web-contents-created. */
export function trackGuestContextMenu(guest: Electron.WebContents): void {
  const id = guest.id;
  guest.on('context-menu', (_event, params) => { lastContextPoint.set(id, { x: params.x, y: params.y }); });
  guest.once('destroyed', () => { lastContextPoint.delete(id); });
}

/**
 * The menu's Copy image: copy the image under the guest's last right-click.
 * False for a guest the asking window does not host, or one never right-clicked.
 */
export function copyGuestImage(host: Electron.WebContents, id: unknown): boolean {
  const guest = hostedGuest(host, id);
  const point = guest ? lastContextPoint.get(guest.id) : undefined;
  if (!guest || !point) return false;
  guest.copyImageAt(point.x, point.y);
  return true;
}

/** Open once; subsequent toolbar clicks restore and raise the same window. */
export function focusBrowserDevTools(guest: Electron.WebContents): void {
  if (!guest.isDevToolsOpened()) guest.openDevTools({ mode: 'detach', activate: true });
  const tools = guest.devToolsWebContents;
  if (!tools || tools.isDestroyed()) return;
  const win = BrowserWindow.fromWebContents(tools);
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  tools.focus();
}
