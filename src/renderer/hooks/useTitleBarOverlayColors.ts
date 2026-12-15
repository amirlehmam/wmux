import { useEffect } from 'react';

/**
 * Keeps the native caption buttons (minimise / maximise / close) in the
 * titlebar's colours.
 *
 * On a framed window those buttons are the OS's `titleBarOverlay`, built in
 * main with fixed dark colours. The OS paints them, so the theme's CSS never
 * reaches them: on the light theme they stayed a dark block in the corner of a
 * light titlebar. This reads the colours the titlebar actually paints
 * (`--ui-bg-0` behind it, `--ui-text-secondary` for its icons) and sends them
 * to main whenever the theme or the UI mode changes.
 *
 * Frameless (clear transparency) windows draw their own buttons
 * (WindowControls), which follow the CSS already; main ignores the call there.
 */
export function useTitleBarOverlayColors(): void {
  useEffect(() => {
    const send = (window as any).wmux?.window?.setTitleBarColors as
      | ((colors: { color: string; symbolColor: string }) => void)
      | undefined;
    if (!send) return;

    const root = document.documentElement;
    let last = '';
    const push = () => {
      const color = resolveCssColor(root, '--ui-bg-0');
      const symbolColor = resolveCssColor(root, '--ui-text-secondary');
      if (!color || !symbolColor) return;
      const key = `${color} ${symbolColor}`;
      if (key === last) return;
      last = key;
      send({ color, symbolColor });
    };

    push();
    const observer = new MutationObserver(push);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['data-ui-theme', 'data-ui-mode', 'style', 'class'],
    });
    return () => observer.disconnect();
  }, []);
}

/**
 * A theme token as `#rrggbb`, resolved through a probe's computed colour so a
 * token defined as `var(...)`, `rgb(...)` or a short hex still reads. Null
 * while it cannot be read or is not opaque: the overlay takes an opaque
 * colour only.
 */
function resolveCssColor(root: HTMLElement, token: string): string | null {
  const probe = root.ownerDocument.createElement('span');
  probe.style.display = 'none';
  probe.style.color = `var(${token})`;
  root.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  return cssColorToHex(computed);
}

/** `#rrggbb` from a computed `rgb()` / `rgba()` or hex colour; null when unreadable or translucent. */
export function cssColorToHex(value: string): string | null {
  const v = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(v)) return v.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(v)) return `#${[...v.slice(1)].map((c) => c + c).join('')}`.toLowerCase();
  const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/i.exec(v);
  if (!m) return null;
  if (m[4] !== undefined) {
    const alpha = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    if (!(alpha >= 1)) return null;
  }
  const hex = (n: string) => Math.round(Math.min(255, Math.max(0, +n))).toString(16).padStart(2, '0');
  return `#${hex(m[1])}${hex(m[2])}${hex(m[3])}`;
}
