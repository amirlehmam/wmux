/**
 * One channel listener that hands each message to the subscribers of its id
 * (#484).
 *
 * Every terminal used to add its own `ipcRenderer.on(PTY_DATA)` and drop the
 * messages for other panes, so with N streaming panes every batch from every
 * pane ran N handlers, and Node warned about the listener count past ten. Here
 * the channel gets a single listener, installed with the first subscriber and
 * removed with the last, and a message costs one map lookup.
 *
 * `listen` attaches the channel listener and returns its removal; it is the
 * only part that knows about IPC, so the dispatch is testable without Electron.
 */
export function createIdDispatcher<T>(
  listen: (handler: (id: string, value: T) => void) => () => void,
): { subscribe(id: string, callback: (value: T) => void): () => void; size(): number } {
  const subscribers = new Map<string, Set<(value: T) => void>>();
  let detach: (() => void) | null = null;

  const dispatch = (id: string, value: T) => {
    const set = subscribers.get(id);
    if (!set) return;
    // A copy: a callback may unsubscribe itself (an exit handler tearing the
    // terminal down) without skipping the next one.
    for (const callback of [...set]) {
      try { callback(value); } catch (err) { console.error('[wmux] pty subscriber failed', err); }
    }
  };

  return {
    subscribe(id, callback) {
      let set = subscribers.get(id);
      if (!set) subscribers.set(id, (set = new Set()));
      set.add(callback);
      if (!detach) detach = listen(dispatch);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        set!.delete(callback);
        if (set!.size === 0 && subscribers.get(id) === set) subscribers.delete(id);
        if (subscribers.size === 0 && detach) { detach(); detach = null; }
      };
    },
    size: () => subscribers.size,
  };
}
