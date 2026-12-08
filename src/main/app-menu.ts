import { Menu, MenuItem } from 'electron';

/**
 * Take the zoom items out of Electron's default application menu (#493).
 *
 * wmux never builds its own menu, so Electron installs its default one, hidden
 * with the title bar but with live accelerators (see webview-menu-shortcuts.ts).
 * Its View → Zoom In / Zoom Out / Actual Size change the window's zoom LEVEL
 * directly, by half a level per press, down to Chromium's floor of 25 %. They
 * skip the [MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR] clamp that the Ctrl+Shift+wheel
 * route (WINDOW_ZOOM) applies, and a key the renderer does not claim (an input
 * field had focus, a rebound font-size shortcut) reaches them. A window shrunk
 * that way stayed shrunk: no wmux gesture brought it back, because Ctrl+wheel
 * and Ctrl+0 zoom the pane, not the window.
 *
 * Window zoom now has one owner, the WINDOW_ZOOM / WINDOW_ZOOM_RESET handlers
 * in ipc-handlers.ts. Every other default item and accelerator is kept as it
 * was, so Ctrl+W, Ctrl+R and the rest behave exactly as before.
 */
const ZOOM_ROLES: ReadonlySet<string> = new Set(['zoomin', 'zoomout', 'resetzoom']);

/** True for a menu item that changes the window's zoom. */
export function isZoomRole(role: string | undefined | null): boolean {
  return !!role && ZOOM_ROLES.has(role.toLowerCase());
}

/** A copy of `menu` without its zoom items, or null when there is no menu. */
export function withoutZoomItems(menu: Electron.Menu | null): Electron.Menu | null {
  if (!menu) return null;
  const copy = new Menu();
  for (const item of menu.items) {
    if (isZoomRole(item.role)) continue;
    if (item.submenu) {
      copy.append(new MenuItem({
        label: item.label,
        // Never the original role: a role menu such as `viewMenu` regenerates
        // its default submenu, zoom items included.
        submenu: withoutZoomItems(item.submenu) ?? undefined,
        visible: item.visible,
        enabled: item.enabled,
      }));
    } else if (item.type === 'separator') {
      copy.append(new MenuItem({ type: 'separator' }));
    } else {
      // Rebuilt rather than moved: a MenuItem belongs to the menu it was
      // created in. A role item regenerates its own action; any other keeps
      // its click handler.
      copy.append(new MenuItem({
        ...(item.role
          ? { role: item.role }
          : { click: item.click as Electron.MenuItemConstructorOptions['click'] }),
        label: item.label,
        accelerator: item.accelerator ?? undefined,
        visible: item.visible,
        enabled: item.enabled,
      }));
    }
  }
  return copy;
}

/** Call once, after `ready`, when Electron has set its default menu. */
export function installAppMenu(): void {
  const menu = withoutZoomItems(Menu.getApplicationMenu());
  if (menu) Menu.setApplicationMenu(menu);
}
