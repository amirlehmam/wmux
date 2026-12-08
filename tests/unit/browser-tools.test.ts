import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ win: null as any, guests: new Map<number, any>() }));
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => state.win },
  webContents: { fromId: (id: number) => state.guests.get(id) },
}));
import { copyGuestImage, focusBrowserDevTools, hostedGuest, trackGuestContextMenu } from '../../src/main/browser-tools';

beforeEach(() => { state.win = null; state.guests.clear(); });

const host = { id: 1 };
const guest = (extra: Record<string, unknown> = {}) => ({
  isDestroyed: () => false, getType: () => 'webview', hostWebContents: host, ...extra,
});

it('finds a webview guest embedded in the asking window', () => {
  const g = guest();
  state.guests.set(7, g);
  expect(hostedGuest(host as any, 7)).toBe(g);
});

it("refuses another window's guest, a non-webview, a destroyed guest and a bad id", () => {
  state.guests.set(7, guest({ hostWebContents: { id: 2 } }));
  state.guests.set(8, guest({ getType: () => 'window' }));
  state.guests.set(9, guest({ isDestroyed: () => true }));
  for (const id of [7, 8, 9, 10, 0, -1, 1.5, '7', null]) expect(hostedGuest(host as any, id)).toBeNull();
});

/**
 * A guest whose own `context-menu` and `destroyed` events the test can fire.
 * The remembered points are module state, so each test uses its own ids, as
 * real guests do.
 */
function trackedGuest(id: number, extra: Record<string, unknown> = {}) {
  const handlers: Record<string, (...args: any[]) => void> = {};
  const g = guest({
    id,
    copyImageAt: vi.fn(),
    on: (event: string, fn: (...args: any[]) => void) => { handlers[event] = fn; },
    once: (event: string, fn: (...args: any[]) => void) => { handlers[event] = fn; },
    ...extra,
  });
  state.guests.set(id, g);
  trackGuestContextMenu(g as any);
  return { g, fire: (event: string, ...args: any[]) => handlers[event]?.(...args) };
}

it("copies at the point of the guest's own last right-click", () => {
  const { g, fire } = trackedGuest(7);
  fire('context-menu', {}, { x: 140, y: 141 });
  expect(copyGuestImage(host as any, 7)).toBe(true);
  expect(g.copyImageAt).toHaveBeenCalledWith(140, 141);
});

it('uses the latest right-click when there were several', () => {
  const { g, fire } = trackedGuest(11);
  fire('context-menu', {}, { x: 1, y: 2 });
  fire('context-menu', {}, { x: 30, y: 40 });
  copyGuestImage(host as any, 11);
  expect(g.copyImageAt).toHaveBeenCalledWith(30, 40);
});

it('copies nothing before any right-click, after the guest is destroyed, or for a foreign guest', () => {
  const fresh = trackedGuest(21);
  expect(copyGuestImage(host as any, 21)).toBe(false);

  const gone = trackedGuest(22);
  gone.fire('context-menu', {}, { x: 5, y: 5 });
  gone.fire('destroyed');
  expect(copyGuestImage(host as any, 22)).toBe(false);

  const theirs = trackedGuest(23, { hostWebContents: { id: 2 } });
  theirs.fire('context-menu', {}, { x: 5, y: 5 });
  expect(copyGuestImage(host as any, 23)).toBe(false);

  for (const { g } of [fresh, gone, theirs]) expect(g.copyImageAt).not.toHaveBeenCalled();
});

it('raises and restores an existing detached DevTools window without creating another', () => {
  state.win = { isDestroyed: () => false, isMinimized: () => true, restore: vi.fn(), show: vi.fn(), focus: vi.fn() };
  const tools = { isDestroyed: () => false, focus: vi.fn() };
  const guest = { isDevToolsOpened: () => true, openDevTools: vi.fn(), devToolsWebContents: tools };
  focusBrowserDevTools(guest as any);
  expect(guest.openDevTools).not.toHaveBeenCalled();
  expect(state.win.restore).toHaveBeenCalledOnce();
  expect(state.win.show).toHaveBeenCalledOnce();
  expect(state.win.focus).toHaveBeenCalledOnce();
  expect(tools.focus).toHaveBeenCalledOnce();
});

it('opens DevTools with activation when the window does not exist yet', () => {
  const guest = { isDevToolsOpened: () => false, openDevTools: vi.fn(), devToolsWebContents: null };
  focusBrowserDevTools(guest as any);
  expect(guest.openDevTools).toHaveBeenCalledWith({ mode: 'detach', activate: true });
});
