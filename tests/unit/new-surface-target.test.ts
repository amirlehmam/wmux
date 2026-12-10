import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null } }));

import { validateSurfaceCreateParams } from '../../src/main/v2-bridge';
import { newSurfaceParams } from '../../src/cli/wmux';

/**
 * #494: a tool run in a wmux terminal could not put a browser tab in its own
 * pane. `new-surface` sent only `type` and `colorScheme`, so the tab went to the
 * workspace's first unlocked pane, and opening a page took a second command.
 */
describe('newSurfaceParams (wmux new-surface flags, #494)', () => {
  const parse = (args: string[], caller: string | undefined = 'surf-me') => newSurfaceParams(args, caller);

  it('keeps the old defaults: a terminal, no pane, nothing else', () => {
    expect(parse([])).toEqual({ params: { type: 'terminal' } });
    expect(parse(['--type', 'browser', '--color-scheme', 'prod']))
      .toEqual({ params: { type: 'browser', colorScheme: 'prod' } });
  });

  it('--pane <id> names that pane', () => {
    expect(parse(['--type', 'browser', '--pane', 'pane-1'])).toEqual({ params: { type: 'browser', paneId: 'pane-1' } });
  });

  it('--pane here asks for the caller\'s pane, and needs a caller', () => {
    expect(parse(['--pane', 'here'])).toEqual({ params: { type: 'terminal', callerPane: true } });
    expect(newSurfaceParams(['--pane', 'here'], undefined)).toEqual({ error: expect.stringMatching(/inside a wmux terminal/) });
  });

  it('--url opens a browser tab on an http(s) page, and nothing else', () => {
    expect(parse(['--type', 'browser', '--url', 'http://localhost:5173/']))
      .toEqual({ params: { type: 'browser', url: 'http://localhost:5173/' } });
    expect(parse(['--url', 'https://example.com'])).toEqual({ error: expect.stringMatching(/--type browser/) });
    for (const bad of ['file:///C:/x.html', 'javascript:alert(1)', 'not a url']) {
      expect(parse(['--type', 'browser', '--url', bad])).toEqual({ error: expect.stringMatching(/http\(s\)/) });
    }
  });

  it('--background adds the tab without switching to it', () => {
    expect(parse(['--type', 'browser', '--pane', 'here', '--background']))
      .toEqual({ params: { type: 'browser', callerPane: true, background: true } });
  });

  it('a flag that lost its value is an error, not the next flag (#247)', () => {
    expect(parse(['--pane', '--url', 'https://example.com'])).toHaveProperty('error');
    expect(parse(['--pane'])).toHaveProperty('error');
  });
});

describe('validateSurfaceCreateParams (main, every pipe client)', () => {
  it('accepts what the CLI sends and the legacy shapes', () => {
    expect(validateSurfaceCreateParams(undefined)).toBeNull();
    expect(validateSurfaceCreateParams({ type: 'markdown' })).toBeNull();
    expect(validateSurfaceCreateParams({ type: 'browser', callerPane: true, url: 'https://example.com', background: true })).toBeNull();
  });

  it('refuses a url that is not http(s), or on a non-browser tab', () => {
    expect(validateSurfaceCreateParams({ type: 'browser', url: 'file:///etc/passwd' })).toMatch(/http\(s\)/);
    expect(validateSurfaceCreateParams({ url: 'https://example.com' })).toMatch(/browser/);
  });

  it('refuses two names for one pane and non-string ids', () => {
    expect(validateSurfaceCreateParams({ paneId: 'pane-1', callerPane: true })).toMatch(/not both/);
    expect(validateSurfaceCreateParams({ paneId: 42 })).toMatch(/paneId/);
    expect(validateSurfaceCreateParams([1])).toMatch(/object/);
  });
});
