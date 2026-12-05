import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hibernationDelayMs,
  clampHibernateMinutes,
  BROWSER_HIBERNATE_MAX_MINUTES,
} from '../../src/renderer/utils/browser-hibernation';
import { DEFAULT_BROWSER_PREFS } from '../../src/renderer/store/settings-slice';

/**
 * Hidden browser surfaces can give their page process back after a while
 * (utils/browser-hibernation.ts). vitest runs in node with no React renderer,
 * so the decision is pinned on the pure function and the wiring on the source,
 * the same split browser-keep-rendering.test.ts uses.
 */

const SRC = join(__dirname, '../../src');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

const hidden = { minutes: 10, visible: false, engine: 'web' as const, keepRendering: false };

describe('hibernationDelayMs', () => {
  it('hibernates a hidden web surface after the configured minutes', () => {
    expect(hibernationDelayMs(hidden)).toBe(10 * 60_000);
  });

  it('is off by default', () => {
    expect(DEFAULT_BROWSER_PREFS.hibernateHiddenAfterMinutes).toBe(0);
    expect(hibernationDelayMs({ ...hidden, minutes: DEFAULT_BROWSER_PREFS.hibernateHiddenAfterMinutes })).toBeNull();
  });

  it('never hibernates a surface on screen', () => {
    expect(hibernationDelayMs({ ...hidden, visible: true })).toBeNull();
  });

  it('never hibernates while an agent holds a keep-rendering lease', () => {
    expect(hibernationDelayMs({ ...hidden, keepRendering: true })).toBeNull();
  });

  it('never hibernates agent mode, whose webview owns a remote session', () => {
    expect(hibernationDelayMs({ ...hidden, engine: 'agent' })).toBeNull();
  });

  it('treats a corrupt stored value as off rather than as zero delay', () => {
    expect(hibernationDelayMs({ ...hidden, minutes: Number.NaN })).toBeNull();
    expect(hibernationDelayMs({ ...hidden, minutes: -5 })).toBeNull();
    expect(hibernationDelayMs({ ...hidden, minutes: 'x' as unknown as number })).toBeNull();
  });
});

describe('clampHibernateMinutes', () => {
  it('rounds and bounds the setting', () => {
    expect(clampHibernateMinutes('15')).toBe(15);
    expect(clampHibernateMinutes(2.4)).toBe(2);
    expect(clampHibernateMinutes(0)).toBe(0);
    expect(clampHibernateMinutes('')).toBe(0);
    expect(clampHibernateMinutes(10 ** 9)).toBe(BROWSER_HIBERNATE_MAX_MINUTES);
  });
});

describe('wiring', () => {
  it('both browser hosts go through the hibernating wrapper with the pref', () => {
    for (const rel of ['renderer/App.tsx', 'renderer/components/SplitPane/PaneWrapper.tsx']) {
      const src = read(rel);
      expect(src, rel).not.toMatch(/<BrowserPane\b/);
      expect(src, rel).toMatch(/<HibernatingBrowserPane\s+hibernateAfterMinutes=\{browserPrefs\.hibernateHiddenAfterMinutes\}/);
    }
  });

  it('the wrapper wakes in the same render the surface is shown', () => {
    const src = read('renderer/components/Browser/HibernatingBrowserPane.tsx');
    expect(src).toMatch(/if \(asleep && delay !== null\)/);
    expect(src).toMatch(/useKeepRendering\(props\.surfaceId\)/);
  });
});
