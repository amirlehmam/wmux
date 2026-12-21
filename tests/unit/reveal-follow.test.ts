import { describe, it, expect } from 'vitest';
import { isFollowingOutput, shouldFollowOnReveal } from '../../src/renderer/utils/reveal-follow';

describe('isFollowingOutput', () => {
  it('is true at the bottom of the buffer', () => {
    expect(isFollowingOutput({ viewportY: 120, baseY: 120 })).toBe(true);
    expect(isFollowingOutput({ viewportY: 0, baseY: 0 })).toBe(true);
  });

  it('is false for a viewport scrolled up', () => {
    expect(isFollowingOutput({ viewportY: 80, baseY: 120 })).toBe(false);
  });
});

describe('shouldFollowOnReveal', () => {
  // The regression: a hidden pane whose rows shrank latched xterm's
  // user-scroll state, so it came back scrolled up from the latest output.
  it('follows again when the terminal was following as it was hidden', () => {
    expect(shouldFollowOnReveal(true, false)).toBe(true);
  });

  it('leaves a terminal the user scrolled up where they left it', () => {
    expect(shouldFollowOnReveal(false, false)).toBe(false);
  });

  it('does nothing when nothing was recorded (never hidden)', () => {
    expect(shouldFollowOnReveal(null, false)).toBe(false);
  });

  it('leaves an engaged prompt anchor in charge of the viewport', () => {
    expect(shouldFollowOnReveal(true, true)).toBe(false);
  });
});
