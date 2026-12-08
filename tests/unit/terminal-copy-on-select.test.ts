import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shouldCopyOnSelect } from '../../src/renderer/utils/terminal-copy-on-select';
import { DEFAULT_TERMINAL_PREFS } from '../../src/renderer/store/settings-slice';

/** #487: copy a terminal selection on mouse release, opt-in. */

const base = { enabled: true, button: 0, hasSelection: true, mouseTracking: false, shiftKey: false };

describe('shouldCopyOnSelect', () => {
  it('copies a selection when the primary button is released', () => {
    expect(shouldCopyOnSelect(base)).toBe(true);
  });

  it('is off by default', () => {
    expect(DEFAULT_TERMINAL_PREFS.copyOnSelect).toBe(false);
    expect(shouldCopyOnSelect({ ...base, enabled: DEFAULT_TERMINAL_PREFS.copyOnSelect })).toBe(false);
  });

  it('copies nothing without a selection (a plain click)', () => {
    expect(shouldCopyOnSelect({ ...base, hasSelection: false })).toBe(false);
  });

  it('ignores the right and middle buttons, which have their own meaning', () => {
    expect(shouldCopyOnSelect({ ...base, button: 1 })).toBe(false);
    expect(shouldCopyOnSelect({ ...base, button: 2 })).toBe(false);
  });

  it('copies in a mouse-tracking app only with Shift, as the right-click setting does', () => {
    expect(shouldCopyOnSelect({ ...base, mouseTracking: true })).toBe(false);
    expect(shouldCopyOnSelect({ ...base, mouseTracking: true, shiftKey: true })).toBe(true);
  });
});

describe('copy on select wiring', () => {
  const hook = readFileSync(join(__dirname, '../../src/renderer/hooks/useTerminal.ts'), 'utf8');

  it('listens for the release on the window, so a drag that ends outside the pane counts', () => {
    expect(hook).toContain("dropHost.addEventListener('mousedown', onSelectPress)");
    expect(hook).toContain("window.addEventListener('mouseup', onRelease, true)");
    expect(hook).toContain("dropHost.removeEventListener('mousedown', onSelectPress)");
  });

  it('keeps the selection: it never clears it after copying', () => {
    const block = hook.slice(hook.indexOf('const onSelectPress'), hook.indexOf("dropHost.addEventListener('dragover'"));
    expect(block).toContain('trimTrailingWhitespace(terminal.getSelection())');
    expect(block).not.toContain('clearSelection');
  });
});
