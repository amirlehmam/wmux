/**
 * topology-mirror.ts — main's copy of each window's workspace / pane / surface
 * layout, so the pipe's read-only list calls and the caller lookup are
 * answered here instead of on a renderer thread busy parsing agent output
 * (#484). Why that is safe, and the ordering rule that keeps it fresh, are in
 * `shared/topology.ts`.
 *
 * A window that has not published (still loading, reloading, or an old
 * renderer) simply has no entry, and every caller falls back to asking the
 * renderer as before. So this can only make an answer faster, never different.
 */
import { parseTopologySnapshot, type TopologySnapshot } from '../shared/topology';

/**
 * Upper bound on one snapshot. The projection holds ids, titles and folders
 * only, a few hundred bytes a pane; this is far beyond any real layout and only
 * stops a misbehaving window from making main parse megabytes.
 */
export const MAX_TOPOLOGY_JSON = 4 * 1024 * 1024;

/** The part of a WebContents this module uses, so tests need no Electron. */
export interface TopologyHost {
  id: number;
  once(event: 'destroyed', listener: () => void): unknown;
  on(event: 'did-start-navigation', listener: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void): unknown;
  on(event: 'render-process-gone', listener: () => void): unknown;
}

const mirrors = new Map<number, TopologySnapshot>();
const watched = new WeakSet<object>();

function watch(host: TopologyHost): void {
  if (watched.has(host)) return;
  watched.add(host);
  const forget = () => { mirrors.delete(host.id); };
  host.once('destroyed', forget);
  // A reload starts an empty store: until the new page publishes, the old
  // layout would answer for panes that no longer exist.
  host.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) forget();
  });
  host.on('render-process-gone', forget);
}

/**
 * Record what a window published. A message that is not a valid snapshot
 * drops the window's entry, so its calls go back to the renderer rather than
 * being answered from a layout main can no longer vouch for.
 */
export function recordTopology(host: TopologyHost, json: unknown): boolean {
  watch(host);
  const snap = typeof json === 'string' && json.length <= MAX_TOPOLOGY_JSON ? parseTopologySnapshot(json) : null;
  if (snap) mirrors.set(host.id, snap);
  else mirrors.delete(host.id);
  return !!snap;
}

/** The window's layout, or null when it has none main can answer from. */
export function topologyFor(webContentsId: number): TopologySnapshot | null {
  return mirrors.get(webContentsId) ?? null;
}

/** Tests only. */
export function resetTopologyMirrors(): void {
  mirrors.clear();
}
