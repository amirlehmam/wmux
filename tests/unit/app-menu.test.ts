import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * #493: Electron's default menu stays live with the title bar hidden, and its
 * View → Zoom In / Zoom Out / Actual Size moved the window's zoom outside the
 * clamp of the WINDOW_ZOOM handler, down to 25 %. The app menu is the default
 * one without those three items.
 */

type FakeItem = {
  role?: string; label: string; type?: string; accelerator?: string | null;
  visible: boolean; enabled: boolean; click?: () => void; submenu?: FakeMenu | null;
};
class FakeMenu { items: FakeItem[] = []; append(item: FakeItem) { this.items.push(item); } }

let current: FakeMenu | null = null;
vi.mock('electron', () => ({
  Menu: Object.assign(FakeMenu, {
    getApplicationMenu: () => current,
    setApplicationMenu: (m: FakeMenu) => { current = m; },
  }),
  MenuItem: class { constructor(o: Record<string, unknown>) { Object.assign(this, { visible: true, enabled: true, label: '' }, o); } },
}));

const { installAppMenu, isZoomRole, withoutZoomItems } = await import('../../src/main/app-menu');

function item(o: Partial<FakeItem>): FakeItem {
  return { label: '', visible: true, enabled: true, ...o };
}

function defaultMenu(): FakeMenu {
  const view = new FakeMenu();
  for (const role of ['reload', 'forceReload', 'toggleDevTools']) view.append(item({ role }));
  view.append(item({ type: 'separator' }));
  for (const role of ['resetZoom', 'zoomIn', 'zoomOut']) view.append(item({ role }));
  view.append(item({ role: 'togglefullscreen' }));
  const win = new FakeMenu();
  win.append(item({ role: 'minimize' }));
  win.append(item({ role: 'close', accelerator: 'CmdOrCtrl+W' }));
  const help = new FakeMenu();
  const learn = vi.fn();
  help.append(item({ label: 'Learn More', click: learn }));
  const top = new FakeMenu();
  top.append(item({ label: 'View', role: 'viewMenu', submenu: view }));
  top.append(item({ label: 'Window', role: 'windowMenu', submenu: win }));
  top.append(item({ label: 'Help', role: 'help', submenu: help }));
  return top;
}

const roles = (m: FakeMenu | null | undefined) => (m?.items ?? []).map((i) => i.role ?? i.type ?? i.label);

describe('withoutZoomItems', () => {
  it('drops the three zoom items and keeps every other item', () => {
    const menu = withoutZoomItems(defaultMenu() as any) as unknown as FakeMenu;
    const view = menu.items[0].submenu as FakeMenu;
    expect(roles(view)).toEqual(['reload', 'forceReload', 'toggleDevTools', 'separator', 'togglefullscreen']);
    expect(roles(menu.items[1].submenu)).toEqual(['minimize', 'close']);
    expect(menu.items[1].submenu!.items[1].accelerator).toBe('CmdOrCtrl+W');
    expect(menu.items[2].submenu!.items[0].click).toBeTypeOf('function');
  });

  it('never keeps a submenu role, which would regenerate the default zoom items', () => {
    const menu = withoutZoomItems(defaultMenu() as any) as unknown as FakeMenu;
    for (const top of menu.items) expect(top.role).toBeUndefined();
    expect(menu.items.map((i) => i.label)).toEqual(['View', 'Window', 'Help']);
  });

  it('matches the roles whatever their case', () => {
    expect(['zoomIn', 'zoomin', 'ZOOMOUT', 'resetZoom'].every(isZoomRole)).toBe(true);
    expect(isZoomRole('reload')).toBe(false);
    expect(isZoomRole(undefined)).toBe(false);
  });

  it('answers null for no menu', () => {
    expect(withoutZoomItems(null)).toBeNull();
  });
});

describe('installAppMenu', () => {
  it('replaces the default menu with the copy', () => {
    current = defaultMenu();
    installAppMenu();
    expect(roles(current!.items[0].submenu)).not.toContain('zoomIn');
  });

  it('is called at startup', () => {
    const main = readFileSync(join(__dirname, '../../src/main/index.ts'), 'utf8');
    expect(main).toMatch(/\n\s+installAppMenu\(\);/);
  });
});

describe('Ctrl+0 resets the window too', () => {
  it('sends the window reset with the pane reset', () => {
    const hook = readFileSync(join(__dirname, '../../src/renderer/hooks/useKeyboardShortcuts.ts'), 'utf8');
    expect(hook).toMatch(/fontSizeReset: \(\) => \{ zoomFocusedPane\(0\); window\.wmux\?\.system\?\.resetZoom\?\.\(\); \}/);
  });

  it('is handled only for the sender window itself, back to 100 %', () => {
    const ipc = readFileSync(join(__dirname, '../../src/main/ipc-handlers.ts'), 'utf8');
    const block = ipc.slice(ipc.indexOf('IPC_CHANNELS.WINDOW_ZOOM_RESET'), ipc.indexOf('IPC_CHANNELS.WINDOW_ZOOM_RESET') + 500);
    expect(block).toContain('win.webContents !== event.sender');
    expect(block).toContain('setZoomFactor(1)');
    expect(block).toContain('syncTitleBarOverlay(win, 1)');
  });
});
