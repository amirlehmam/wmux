/**
 * topology-publisher.ts — Sends main this window's workspace / pane / surface
 * layout whenever it changes, so main can answer the pipe's list calls without
 * waiting on this thread (#484; the reasons are in `shared/topology.ts`).
 *
 * It MUST publish synchronously, inside the store subscription. A pipe call
 * that changes the layout gets its `executeJavaScript` reply after the store
 * update that made the change, and Electron delivers this window's IPC messages
 * to main in the order they were sent, so the snapshot always lands before the
 * reply. Debouncing it, or deferring it to a microtask or a timer, would let a
 * script list panes from before the pane it just created.
 *
 * Cheap enough to run on every store update: it does nothing unless the
 * `workspaces` array or the active workspace changed, and it sends only when
 * the projection (ids, titles, folders, the tree's shape) really differs. A
 * browser navigating or a prompt reporting its folder changes `workspaces`
 * but not the projection, so it costs one walk and one string compare.
 */
import { useStore } from './store';
import { projectTopology } from '../shared/topology';
import type { SplitNode } from '../shared/types';

interface TopologySource {
  workspaces: readonly { id: string; title: string; cwd?: string; shell?: string; splitTree: SplitNode }[];
  activeWorkspaceId: string | null | undefined;
}

/** A store listener that calls `send` with the projection's JSON when it changes. */
export function createTopologyPublisher(send: (json: string) => void): (state: TopologySource) => void {
  let lastWorkspaces: TopologySource['workspaces'] | undefined;
  let lastActive: string | null | undefined;
  let lastJson = '';
  return (state) => {
    if (state.workspaces === lastWorkspaces && state.activeWorkspaceId === lastActive) return;
    lastWorkspaces = state.workspaces;
    lastActive = state.activeWorkspaceId;
    const json = JSON.stringify(projectTopology(state.workspaces, state.activeWorkspaceId));
    if (json === lastJson) return;
    lastJson = json;
    send(json);
  };
}

let started = false;

/**
 * Start publishing for the window's lifetime. Idempotent: React StrictMode
 * runs the mounting effect twice, and two subscriptions would send twice.
 */
export function startTopologyPublisher(): void {
  const publish = (window as { wmux?: { topology?: { publish?: (json: string) => void } } }).wmux?.topology?.publish;
  if (started || !publish) return;
  started = true;
  const listener = createTopologyPublisher(publish);
  listener(useStore.getState());
  useStore.subscribe(listener);
}
