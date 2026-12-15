// @vitest-environment jsdom
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MarkdownPane from '../../src/renderer/components/Markdown/MarkdownPane';

// Issue #495: local images (#380) showed for a few seconds and then vanished,
// or never appeared. React 19 rewrites innerHTML whenever the
// dangerouslySetInnerHTML object changes identity, and the pane built a fresh
// literal on every render. Any unrelated re-render (a resize, the Copied flag,
// a focus re-stat) replaced the hydrated <img> with a bare placeholder, and the
// hydration effect did not run again because `html` had not changed.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

describe('MarkdownPane re-render (#495)', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    (window as unknown as { wmux: unknown }).wmux = {
      markdown: { readImage: vi.fn(async () => ({ dataUrl: PNG })) },
    };
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as unknown as { wmux?: unknown }).wmux;
  });

  const render = (onViewModeChange: () => void) =>
    createElement(MarkdownPane, {
      surfaceId: 'surf-1',
      content: '# Title\n\n![a](a.png)\n\n```\ncode\n```\n',
      filePath: 'C:\\docs\\test.md',
      viewMode: 'preview',
      onViewModeChange,
    });

  it('keeps a hydrated image and the code copy button across an unrelated re-render', async () => {
    await act(async () => root.render(render(() => {})));
    const img = host.querySelector<HTMLImageElement>('img[data-local-src]');
    expect(img?.getAttribute('src')).toBe(PNG);
    expect(host.querySelector('.markdown-pane__code-copy')).not.toBeNull();

    // A new callback identity re-renders the pane without changing `content`.
    await act(async () => root.render(render(() => {})));

    const after = host.querySelector<HTMLImageElement>('img[data-local-src]');
    expect(after).toBe(img);
    expect(after?.getAttribute('src')).toBe(PNG);
    expect(host.querySelector('.markdown-pane__code-copy')).not.toBeNull();
  });
});
