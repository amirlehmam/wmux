import type { BrowserEngine } from '../../shared/types';

/**
 * Hibernate a browser surface nobody is looking at.
 *
 * Every workspace stays mounted so its terminals keep running (App.tsx), and
 * that used to hold for its browser surfaces too: a split-tree browser tab and
 * a workspace's side-panel browser kept a live <webview>, and with it a guest
 * renderer process, for as long as the workspace existed. Hidden with
 * `visibility`, the guest is throttled like a background tab, but its memory
 * stays where it is. Fourteen workspaces that each opened a page once kept
 * fourteen page processes alive.
 *
 * With hibernation on, a surface that has been hidden for the configured time
 * unmounts its webview, which destroys the guest and gives its process back.
 * The page comes back when the surface is shown again: the URL and the
 * back/forward stack are already persisted on every navigation (#40, #315), so
 * remounting restores them the way a restart does. What is lost is what a
 * restart loses too: scroll position, unsaved form input, a running page.
 *
 * Off by default, because a hibernated surface has no webContents for
 * `wmux browser --surface <id>` or a CDP client to drive until the user shows
 * it again. Never applied while an agent holds a keep-rendering lease on the
 * surface (utils/browser-keep-rendering.ts), and never in agent mode, whose
 * webview is the agent-browser dashboard and owns a remote session.
 */

/** Upper bound for the setting, in minutes (one day). */
export const BROWSER_HIBERNATE_MAX_MINUTES = 24 * 60;

/** Clamp a stored or typed value: 0 (off) .. one day, whole minutes. */
export function clampHibernateMinutes(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(BROWSER_HIBERNATE_MAX_MINUTES, Math.round(n));
}

/**
 * Milliseconds a surface must stay hidden before it hibernates, or null when it
 * must stay awake. Pure, so every reason to stay awake is testable without a
 * webview or a React renderer.
 */
export function hibernationDelayMs(s: {
  /** The setting; 0 means off. */
  minutes: number;
  visible: boolean;
  engine: BrowserEngine;
  /** An agent is driving this surface (keep-rendering lease). */
  keepRendering: boolean;
}): number | null {
  const minutes = clampHibernateMinutes(s.minutes);
  if (minutes === 0) return null;
  if (s.visible) return null;
  if (s.engine === 'agent') return null;
  if (s.keepRendering) return null;
  return minutes * 60_000;
}
