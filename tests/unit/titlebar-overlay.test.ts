import { describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  applyTitleBarColors,
  overlayHeightForZoom,
  parseTitleBarColors,
  syncTitleBarOverlay,
  TITLEBAR_CSS_HEIGHT,
} from '../../src/main/titlebar-overlay';
import { cssColorToHex } from '../../src/renderer/hooks/useTitleBarOverlayColors';

// Issue #465: zoomed out, the native caption buttons stayed 38 window pixels
// tall and 137 wide over a titlebar that had shrunk, and covered the settings
// button.
describe('caption overlay under page zoom (#465)', () => {
  it('keeps the overlay as tall as the titlebar at every zoom step', () => {
    expect(overlayHeightForZoom(1)).toBe(38);
    expect(overlayHeightForZoom(0.7)).toBe(27);
    expect(overlayHeightForZoom(0.5)).toBe(19);
    expect(overlayHeightForZoom(2)).toBe(76);
  });

  it('falls back to 100 % for a zoom it cannot use', () => {
    expect(overlayHeightForZoom(0)).toBe(38);
    expect(overlayHeightForZoom(Number.NaN)).toBe(38);
  });

  it('resizes the overlay from the window zoom, or the one it is given', () => {
    const setTitleBarOverlay = vi.fn();
    const win = { isDestroyed: () => false, setTitleBarOverlay, webContents: { getZoomFactor: () => 0.7 } };
    syncTitleBarOverlay(win as any);
    expect(setTitleBarOverlay).toHaveBeenLastCalledWith({ height: 27 });
    syncTitleBarOverlay(win as any, 1.5);
    expect(setTitleBarOverlay).toHaveBeenLastCalledWith({ height: 57 });
  });

  it('leaves a frameless or destroyed window alone', () => {
    const frameless = {
      isDestroyed: () => false,
      setTitleBarOverlay: () => { throw new Error('Titlebar overlay is not enabled'); },
      webContents: { getZoomFactor: () => 0.7 },
    };
    expect(() => syncTitleBarOverlay(frameless as any)).not.toThrow();
    const setTitleBarOverlay = vi.fn();
    syncTitleBarOverlay({ isDestroyed: () => true, setTitleBarOverlay } as any);
    expect(setTitleBarOverlay).not.toHaveBeenCalled();
  });

  it('the titlebar is the height the overlay is computed from, and reserves the buttons by env()', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/styles/titlebar.css'), 'utf8');
    const rule = (selector: string) => css.slice(css.indexOf(`${selector} {`), css.indexOf('}', css.indexOf(`${selector} {`)));
    expect(rule('.titlebar')).toContain(`height: ${TITLEBAR_CSS_HEIGHT}px`);
    expect(rule('.titlebar__right')).toContain('env(titlebar-area-width');
  });
});

// The caption buttons were built dark and never repainted, so on the light
// theme they stayed a dark block on a light titlebar.
describe('caption overlay follows the UI theme', () => {
  it('accepts only a pair of #rrggbb colours', () => {
    expect(parseTitleBarColors({ color: '#e8edf4', symbolColor: '#46556b' }))
      .toEqual({ color: '#e8edf4', symbolColor: '#46556b' });
    expect(parseTitleBarColors({ color: 'red', symbolColor: '#46556b' })).toBeNull();
    expect(parseTitleBarColors({ color: '#e8edf4' })).toBeNull();
    expect(parseTitleBarColors(null)).toBeNull();
    expect(parseTitleBarColors('#e8edf4')).toBeNull();
  });

  it('repaints the overlay with the colours it is given', () => {
    const setTitleBarOverlay = vi.fn();
    applyTitleBarColors({ isDestroyed: () => false, setTitleBarOverlay } as any, { color: '#e8edf4', symbolColor: '#46556b' });
    expect(setTitleBarOverlay).toHaveBeenCalledWith({ color: '#e8edf4', symbolColor: '#46556b' });
  });

  it('leaves a frameless or destroyed window alone', () => {
    const frameless = { isDestroyed: () => false, setTitleBarOverlay: () => { throw new Error('Titlebar overlay is not enabled'); } };
    expect(() => applyTitleBarColors(frameless as any, { color: '#e8edf4', symbolColor: '#46556b' })).not.toThrow();
    const setTitleBarOverlay = vi.fn();
    applyTitleBarColors({ isDestroyed: () => true, setTitleBarOverlay } as any, { color: '#e8edf4', symbolColor: '#46556b' });
    expect(setTitleBarOverlay).not.toHaveBeenCalled();
  });

  it('reads computed colours as opaque hex only', () => {
    expect(cssColorToHex('rgb(232, 237, 244)')).toBe('#e8edf4');
    expect(cssColorToHex('rgba(70, 85, 107, 1)')).toBe('#46556b');
    expect(cssColorToHex('#ABC')).toBe('#aabbcc');
    expect(cssColorToHex('rgba(0, 0, 0, 0.5)')).toBeNull();
    expect(cssColorToHex('')).toBeNull();
  });
});
