import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * visibility: hidden stops paint but not CSS animations, so an infinite one in
 * an inactive workspace or a background tab (an agent tab's pulsing dot, an
 * indeterminate progress stripe) recalculated style every frame for nobody.
 * Measured in Chromium with these selectors: 60 animated elements in a hidden
 * layer cost ~60 style recalcs a second; with the rule, none, and the bell's
 * one-shot fade still reaches animationend.
 *
 * vitest runs in node with no style engine, so the rule and its wiring are
 * pinned on the source.
 */

const root = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('animations in hidden layers', () => {
  const css = read('src/renderer/styles/global.css');

  it('pauses every animation under a hidden layer, pseudo-elements included', () => {
    const rule = css.match(/\[data-hidden-layer\] \*,\s*\[data-hidden-layer\] \*::before,\s*\[data-hidden-layer\] \*:not\(\.terminal-pane__container--bell\)::after\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    // The animations are declared on more specific selectors, e.g.
    // .surface-tab[data-agent-state='working']::before, so only !important wins.
    expect(rule![1]).toMatch(/animation-play-state:\s*paused\s*!important/);
  });

  it('marks an inactive workspace as a hidden layer', () => {
    const app = read('src/renderer/App.tsx');
    expect(app).toMatch(/data-hidden-layer=\{ws\.id === activeWorkspaceId \? undefined : ''\}/);
  });

  it('marks a background tab as a hidden layer', () => {
    const pane = read('src/renderer/components/SplitPane/PaneWrapper.tsx');
    expect(pane).toMatch(/data-hidden-layer=\{isVisible \? undefined : ''\}/);
  });
});
