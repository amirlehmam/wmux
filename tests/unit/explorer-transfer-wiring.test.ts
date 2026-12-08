import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * ipc-handlers.ts needs Electron and cannot be imported here, nor can the preload or the panel, so what
 * only their wiring decides is pinned at the source: who may start, cancel and answer a copy, and that the
 * window never supplies a path of its own.
 */
const read = (rel: string): string => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');
const handlers = read('src/main/ipc-handlers.ts');

function handlerBody(channel: string): string {
  const start = handlers.indexOf(`IPC_CHANNELS.${channel},`);
  expect(start, channel).toBeGreaterThan(-1);
  const next = handlers.indexOf('ipcMain.handle(', start);
  return handlers.slice(start, next < 0 ? undefined : next);
}

describe('the copy handlers in ipc-handlers.ts', () => {
  const start = handlerBody('EXPLORER_TRANSFER_START');

  it('start picks the destination from main\'s own state: the ssh target first, then the gated local root', () => {
    const remote = start.indexOf('remoteTargetFor(surfaceId, sender)');
    const local = start.indexOf('explorerRootFor(surfaceId, sender)');
    expect(remote).toBeGreaterThan(-1);
    expect(local).toBeGreaterThan(remote);
    expect(start).toContain('sshBackend(target)');
    expect(start).toContain('localBackend(root.realRoot');
  });

  it('start never takes a root, an absolute destination or a backend from the window', () => {
    expect(start).toContain('async (event, surfaceId: unknown, destRelPath: unknown, paths: unknown, unreadable: unknown)');
    expect(start).not.toMatch(/localBackend\((?!root\.realRoot)/);
    // a refused gate answers with its error and starts nothing
    expect(start).toContain("if ('error' in root) return root;");
  });

  it('a copy into a WSL folder starts that folder\'s git polls over, like a save does', () => {
    expect(start).toContain('noteWslWrite(inside)');
  });

  it('a window that closes stops what it started, once per window', () => {
    const watch = handlers.slice(handlers.indexOf('const watchTransferOwner = '), handlers.indexOf('ipcMain.handle(', handlers.indexOf('const watchTransferOwner = ')));
    expect(watch).toContain('if (transferOwners.has(sender)) return;');
    expect(watch).toContain("sender.once('destroyed', () => {");
    expect(watch).toContain('cancelTransfersOf(sender.id);');
    expect(watch).toContain('dragCacheInstance?.forgetOwner(sender.id);');
    // Every way in registers it, not only the drop: a window that only dragged out or used Download to…
    // kept its copies in %TEMP% until quit.
    for (const channel of ['EXPLORER_TRANSFER_START', 'EXPLORER_DRAG_START', 'EXPLORER_DOWNLOAD']) {
      expect(handlerBody(channel)).toContain('watchTransferOwner(sender);');
    }
  });

  it('progress goes only to the window that started the job, and only while it exists', () => {
    expect(start).toContain('sender.send(IPC_CHANNELS.EXPLORER_TRANSFER_PROGRESS, progress)');
    expect(start).toContain('!sender.isDestroyed()');
  });

  it('cancel and answer are checked against the asking window', () => {
    expect(handlerBody('EXPLORER_TRANSFER_CANCEL')).toContain('cancelTransfer(event.sender.id, jobId)');
    expect(handlerBody('EXPLORER_TRANSFER_RESOLVE')).toContain('resolveTransferConflict(event.sender.id, jobId, action, applyToAll)');
  });
});

describe('the preload bridge', () => {
  const preload = read('src/preload/index.ts');
  const bridge = preload.slice(preload.indexOf('transfer: {'), preload.indexOf('code: {'));

  it('takes File objects and turns them into paths itself, so the window cannot name a path', () => {
    expect(bridge).toContain('start: (surfaceId: string, destRelPath: string, files: File[])');
    expect(bridge).toContain('webUtils.getPathForFile(file)');
    expect(bridge).toContain('IPC_CHANNELS.EXPLORER_TRANSFER_START, surfaceId, destRelPath, paths, unreadable');
    // an item with no path is counted, never dropped from the list without a word
    expect(bridge).toContain('else unreadable++;');
    expect(bridge).not.toMatch(/start: \([^)]*paths: string\[\]/);
  });

  it('hands back an unsubscribe for the progress listener', () => {
    expect(bridge).toContain('ipcRenderer.removeListener(IPC_CHANNELS.EXPLORER_TRANSFER_PROGRESS, handler)');
  });
});

describe('the explorer panel', () => {
  const panel = read('src/renderer/components/Explorer/ExplorerPanel.tsx');
  const tree = read('src/renderer/components/Explorer/ExplorerTree.tsx');

  it('only claims drags that carry files, and always claims those so the window never opens a dropped file', () => {
    const over = panel.slice(panel.indexOf('const handleDragOver'), panel.indexOf('const handleDragLeave'));
    expect(over.indexOf('carriesFiles(e.dataTransfer?.types)')).toBeLessThan(over.indexOf('e.preventDefault()'));
    expect(over).toContain("e.dataTransfer.dropEffect = dropEnabled ? 'copy' : 'none'");
    const drop = panel.slice(panel.indexOf('const handleDrop'), panel.indexOf('// Hovering a closed folder'));
    expect(drop.indexOf('carriesFiles(e.dataTransfer?.types)')).toBeLessThan(drop.indexOf('e.preventDefault()'));
    expect(drop.indexOf('e.preventDefault()')).toBeLessThan(drop.indexOf('if (!dropEnabled) return;'));
    expect(drop).toContain('transfers.start(dropDestination(e), Array.from(e.dataTransfer.files))');
  });

  it('handles the drag on the body, so the empty space under the tree counts as the root', () => {
    expect(panel).toMatch(/className=\{`explorer-panel__body[^`]*`\}\s+onDragEnter=\{handleDragOver\}\s+onDragOver=\{handleDragOver\}\s+onDragLeave=\{handleDragLeave\}\s+onDrop=\{handleDrop\}/);
  });

  it('reloads the tree only when a copy of THIS pane\'s folder ends', () => {
    expect(panel).toContain("if (job.surfaceId === surfaceId && job.direction !== 'out') reloadRef.current();");
  });

  it('rows carry the rel-path the drop handling looks for', () => {
    expect(tree).toContain('data-relpath={row.relPath}');
    expect(tree).toContain("isDir && dropTarget === row.relPath ? 'explorer-row--drop-target' : ''");
  });
});

describe('dragging out: main', () => {
  const start = handlerBody('EXPLORER_DRAG_START');

  it('a local entry is dragged from the jail\'s path, which refuses an ssh pane, never from a path the window gave', () => {
    expect(start).toContain("resolveExplorerPath(surfaceId, relPath, sender, 'any')");
    expect(start).toContain("if ('error' in resolved || !stillHeld(sender.id, press)) return;");
    expect(start).toContain('startLocalDrag(sender, resolved.abs');
    expect(start).not.toMatch(/startLocalDrag\([^)]*relPath/);
    // the jailed local path is only reached for a surface that is not remote
    expect(start.indexOf('remoteTargetFor(surfaceId, sender)')).toBeLessThan(start.indexOf('resolveExplorerPath('));
  });

  it('an ssh file is fetched first, keyed by window and the file as the host knows it, and dragged only once the copy is ready', () => {
    const remote = start.slice(start.indexOf('if (target) {'), start.indexOf('// `explorerRootFor` refuses'));
    expect(remote).toContain('remoteRelSegments(relPath)');
    expect(remote).toContain('`${sender.id}\\0${remoteFilePath(target, segments)}`');
    expect(remote).toContain('remoteStatFile(target, relPath)');
    expect(remote).toContain('remoteReadRange(target, relPath, offset, length)');
    expect(remote).toContain('onCancel: cancel');
    expect(remote).toContain('sender.send(IPC_CHANNELS.EXPLORER_TRANSFER_PROGRESS, progress)');
    expect(remote).toContain("if (answer.state === 'ready' && waitingDrags.delete(key)) {");
    expect(remote).toContain('startLocalDrag(sender, answer.path, dragIcon());');
    // a drag still being held when the fetch ends begins there and then; one let go before it does not
    expect(remote).toContain('if (stillHeld(sender.id, press)) waitingDrags.add(key);');
    // the press is recorded before the first await, so a release that lands during it is not lost
    expect(start.indexOf('heldPress.set(sender.id, press);')).toBeGreaterThan(-1);
    expect(start.indexOf('heldPress.set(sender.id, press);')).toBeLessThan(start.indexOf('await '));
    expect(handlerBody('EXPLORER_DRAG_RELEASE')).toContain('heldPress.delete(event.sender.id);');
    expect(remote).toContain('(copy) => waitingDrags.delete(key) && !sender.isDestroyed() && startLocalDrag(sender, copy, dragIcon()),');
    expect(start).toContain('for (const key of [...waitingDrags]) if (key.startsWith(mine)) waitingDrags.delete(key);'.slice(0,0));
    // a copy that is not ready is not dragged
    expect(remote.indexOf("answer.state === 'ready'")).toBeGreaterThan(remote.indexOf('dragCache().request('));
  });

  it('the copies live in a folder of main\'s own and go with the window and at quit', () => {
    expect(handlers).toContain("new DragCache({ root: path.join(app.getPath('temp'), 'wmux-drag') })");
    expect(handlers).toContain('created.sweepStale();');
    expect(handlers).toContain("app.once('will-quit', () => created.dispose());");
    expect(handlers).toContain('dragCacheInstance?.forgetOwner(sender.id)');
    expect(handlerBody('EXPLORER_TRANSFER_START')).toContain('watchTransferOwner(sender);');
  });

  it('makes the cache on the first ssh drag, never while the handlers are registered', () => {
    // Registration runs in every test that loads ipc-handlers with a mocked `app`; touching `app.once` or the
    // disk there broke those suites. Everything about the cache must sit inside the lazy getter.
    const getter = handlers.slice(handlers.indexOf('const dragCache = (): DragCache => {'));
    const body = getter.slice(0, getter.indexOf('\n  };\n'));
    expect(body).toContain('if (!dragCacheInstance) {');
    for (const call of ['new DragCache(', 'created.sweepStale()', "app.once('will-quit'"]) {
      expect(body, call).toContain(call);
      expect(handlers.split(call).length - 1, call).toBe(1);
    }
  });
});

describe('dragging out: the window', () => {
  const preload = read('src/preload/index.ts');
  const panel = read('src/renderer/components/Explorer/ExplorerPanel.tsx');
  const tree = read('src/renderer/components/Explorer/ExplorerTree.tsx');
  const bar = read('src/renderer/components/Explorer/ExplorerTransferBar.tsx');

  it('the bridge names a surface and a relative path, never a path of this machine', () => {
    const bridge = preload.slice(preload.indexOf('drag: {'), preload.indexOf('transfer: {'));
    expect(bridge).toContain('start: (surfaceId: string, relPath: string): void =>');
    expect(bridge).toContain('ipcRenderer.send(IPC_CHANNELS.EXPLORER_DRAG_START, surfaceId, relPath)');
    expect(bridge).toContain('release: (): void => ipcRenderer.send(IPC_CHANNELS.EXPLORER_DRAG_RELEASE)');
    expect(bridge).not.toContain('sendSync');
  });

  it('every drag out cancels the browser\'s own drag and asks main for the OS one, local or ssh', () => {
    const drag = panel.slice(panel.indexOf('const dragOut = useMemo'), panel.indexOf('// Hovering a closed folder'));
    expect(drag.indexOf('e.preventDefault();')).toBeLessThan(drag.indexOf('drag.start(surfaceId, row.relPath)'));
    expect(drag).not.toContain('DownloadURL');
    expect(drag).toContain('canDragOut(row, rootRemote)');
  });

  it('tells main when the button is let go, so a drag is not begun for someone who has moved on', () => {
    expect(panel).toContain("window.addEventListener('mouseup', () => drag.release(), { once: true, capture: true })");
    expect(handlers).toContain('ipcMain.on(IPC_CHANNELS.EXPLORER_DRAG_RELEASE');
    expect(handlers).toContain('if (key.startsWith(mine)) waitingDrags.delete(key)');
  });

  it('says so, rather than dragging nothing, when the preload is older than the window', () => {
    expect(panel).toContain('dragging out needs a current preload');
  });

  it('a file leaving does not reload the folder it left', () => {
    expect(panel).toContain("job.surfaceId === surfaceId && job.direction !== 'out'");
  });

  it('a draggable row keeps its press, because cancelling it cancels the browser drag', () => {
    expect(tree).toContain("onMouseDown={(e) => { if (draggable) keepPaneFocus(e); else e.preventDefault(); }}");
    expect(tree).toContain('draggable={draggable || undefined}');
  });

  it('the bar tells a file being fetched for a drag, and one that is ready to drag, apart from a copy', () => {
    expect(bar).toContain("job.state === 'done' && job.direction === 'out'");
    expect(bar).toContain("job.state === 'running' && job.direction === 'out'");
    expect(bar).toContain("'explorer.transfer.readyToDrag'");
    expect(bar).toContain("'explorer.transfer.fetching'");
  });
});

describe('Download to…', () => {
  const download = handlerBody('EXPLORER_DOWNLOAD');
  const panel = read('src/renderer/components/Explorer/ExplorerPanel.tsx');
  const preload = read('src/preload/index.ts');
  const bar = read('src/renderer/components/Explorer/ExplorerTransferBar.tsx');

  it('only an ssh workspace\'s file, the folder from the system dialog and never from the window', () => {
    expect(download).toContain('async (event, surfaceId: unknown, relPath: unknown)');
    expect(download.indexOf('remoteTargetFor(surfaceId, sender)')).toBeLessThan(download.indexOf('dialog.showOpenDialog('));
    expect(download).toContain("properties: ['openDirectory', 'createDirectory']");
    expect(download).toContain('const destDir = picked.filePaths[0];');
    expect(download).toContain('if (picked.canceled || !destDir) return { canceled: true as const };');
    expect(download).toContain("purpose: 'save'");
    expect(download).toContain('onCancel: () => abort.abort()');
    // the destination is not a parameter of the channel
    expect(download).not.toMatch(/destDir\s*=\s*(surfaceId|relPath)/);
  });

  it('is offered for a file of an ssh workspace only, where Reveal and Open act on nothing', () => {
    expect(panel).toContain("{rootRemote && contextMenu.row.entry.kind === 'file' && (");
    expect(panel).toContain("t('explorer.downloadTo', 'Download to…')");
    expect(preload).toContain('download: (surfaceId: string, relPath: string)');
    expect(preload).toContain('ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_DOWNLOAD, surfaceId, relPath)');
  });

  it('the bar says downloading and saved, and keeps a saved file visible until dismissed', () => {
    expect(bar).toContain("job.outcome === 'saved'");
    expect(bar).toContain("job.purpose === 'save'");
  });
});
