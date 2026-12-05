import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RENDER_PAUSED_CLASS, setTerminalRenderPaused } from '../../src/renderer/utils/terminal-render-pause';

/**
 * xterm pauses its renderer only when its screen element is off the viewport
 * (IntersectionObserver). A terminal in a background tab or an inactive
 * workspace is hidden with `visibility: hidden` and stays inside the window, so
 * it kept drawing every chunk of output. Measured in Chromium with xterm 6.0.0:
 * a terminal in a `visibility: hidden` layer rendered as often as a visible one
 * and its RenderService stayed unpaused; the same terminal translated off screen
 * paused and rendered nothing.
 *
 * vitest runs in node with no layout or observer, so the class toggle is pinned
 * on the pure helper and the wiring on the source.
 */

function fakeHost() {
  const classes = new Set<string>();
  return {
    classes,
    classList: {
      toggle(token: string, force?: boolean) {
        const on = force ?? !classes.has(token);
        if (on) classes.add(token); else classes.delete(token);
        return on;
      },
    },
  };
}

describe('setTerminalRenderPaused', () => {
  it('adds the class while hidden and removes it when shown', () => {
    const host = fakeHost();
    setTerminalRenderPaused(host, true);
    expect(host.classes.has(RENDER_PAUSED_CLASS)).toBe(true);
    setTerminalRenderPaused(host, true);
    expect(host.classes.has(RENDER_PAUSED_CLASS)).toBe(true);
    setTerminalRenderPaused(host, false);
    expect(host.classes.has(RENDER_PAUSED_CLASS)).toBe(false);
  });

  it('tolerates a terminal that has no host element yet', () => {
    expect(() => setTerminalRenderPaused(null, true)).not.toThrow();
    expect(() => setTerminalRenderPaused(undefined, false)).not.toThrow();
  });
});

describe('render pause wiring', () => {
  const root = join(__dirname, '..', '..');
  const css = readFileSync(join(root, 'src/renderer/styles/terminal.css'), 'utf8');
  const hook = readFileSync(join(root, 'src/renderer/hooks/useTerminal.ts'), 'utf8');

  it('moves the host off screen with a transform, which keeps the size FitAddon measures', () => {
    const rule = css.match(new RegExp(`\\.${RENDER_PAUSED_CLASS}\\s*\\{([^}]*)\\}`));
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/transform:\s*translateX\(-\d{5,}px\)/);
    // Moving it with left/top or display would change layout, and the PTY's size with it.
    expect(rule![1]).not.toMatch(/display|left|top|width|height|position/);
  });

  it('pauses the terminal whenever it is not visible, in the visibility effect', () => {
    expect(hook).toMatch(/setTerminalRenderPaused\(terminalRef\.current, !visible\)/);
    const effect = hook.slice(hook.indexOf('setTerminalRenderPaused(terminalRef.current'));
    const deps = effect.match(/\}, \[([^\]]*)\]\);/);
    expect(deps?.[1]).toContain('visible');
  });
});
