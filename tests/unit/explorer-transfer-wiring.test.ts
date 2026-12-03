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
    expect(start).toContain('async (event, surfaceId: unknown, destRelPath: unknown, paths: unknown)');
    expect(start).not.toMatch(/localBackend\((?!root\.realRoot)/);
    // a refused gate answers with its error and starts nothing
    expect(start).toContain("if ('error' in root) return root;");
  });

  it('a copy into a WSL folder starts that folder\'s git polls over, like a save does', () => {
    expect(start).toContain('noteWslWrite(inside)');
  });

  it('a window that closes stops what it started, once per window', () => {
    expect(start).toContain("sender.once('destroyed', () => {");
    expect(start).toContain('cancelTransfersOf(sender.id);');
    expect(start).toContain('transferOwners');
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
    expect(bridge).toContain('IPC_CHANNELS.EXPLORER_TRANSFER_START, surfaceId, destRelPath, paths');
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
  const url = handlerBody('EXPLORER_DRAG_URL');

  it('a local drag comes from the jail, which refuses an ssh pane, and never from a path the window gave', () => {
    expect(start).toContain("resolveExplorerPath(surfaceId, relPath, event.sender, 'any')");
    expect(start.indexOf('resolveExplorerPath(')).toBeLessThan(start.indexOf('startLocalDrag('));
    expect(start).toContain("if ('error' in resolved) return;");
    expect(start).toContain('startLocalDrag(event.sender, resolved.abs');
    expect(start).not.toMatch(/startLocalDrag\([^)]*relPath/);
  });

  it('an ssh drag is a token for (window, surface, relative path), resolved only when the drop asks', () => {
    expect(url).toContain('ownsLiveSurface(surfaceId, event.sender)');
    expect(url.indexOf('ownsLiveSurface(')).toBeLessThan(url.indexOf('registerDragDownload('));
    expect(url).toContain('event.returnValue = null;');
    const open = url.slice(url.indexOf('open: async (cancel)'));
    expect(open.indexOf('remoteTargetFor(surfaceId, sender)')).toBeLessThan(open.indexOf('remoteStatFile('));
    expect(open).toContain('remoteReadRange(target, relPath, offset, length)');
    expect(open).toContain('onCancel: cancel');
    expect(open).toContain('sender.send(IPC_CHANNELS.EXPLORER_TRANSFER_PROGRESS, progress)');
  });

  it('the loopback server is started by the window that shows an ssh workspace, and only for a surface it owns', () => {
    const prepare = handlerBody('EXPLORER_DRAG_PREPARE');
    expect(prepare).toContain('ownsLiveSurface(surfaceId, event.sender)');
    expect(prepare).toContain('await ensureDragServer()');
  });

  it('a window that closes loses its tokens as well as its copies', () => {
    expect(handlerBody('EXPLORER_TRANSFER_START')).toContain('forgetDragDownloadsOf(sender.id)');
  });
});

describe('dragging out: the window', () => {
  const preload = read('src/preload/index.ts');
  const panel = read('src/renderer/components/Explorer/ExplorerPanel.tsx');
  const tree = read('src/renderer/components/Explorer/ExplorerTree.tsx');

  it('the bridge names a surface and a relative path, never a path of this machine', () => {
    const bridge = preload.slice(preload.indexOf('drag: {'), preload.indexOf('transfer: {'));
    expect(bridge).toContain('start: (surfaceId: string, relPath: string): void =>');
    expect(bridge).toContain('url: (surfaceId: string, relPath: string)');
    expect(bridge).toContain('ipcRenderer.sendSync(IPC_CHANNELS.EXPLORER_DRAG_URL, surfaceId, relPath)');
  });

  it('a local entry cancels the browser drag and lets the OS drag; an ssh file carries a DownloadURL', () => {
    const drag = panel.slice(panel.indexOf('const dragOut = useMemo'), panel.indexOf('// The loopback server behind an ssh drag'));
    const local = drag.slice(drag.indexOf('if (!rootRemote) {'), drag.indexOf('const prepared'));
    expect(local).toContain('e.preventDefault();');
    expect(local).toContain('drag.start(surfaceId, row.relPath);');
    expect(drag).toContain("e.dataTransfer.setData('DownloadURL', `application/octet-stream:${dragFileName(row.entry.name)}:${prepared.url}`)");
    // no URL means no drag, rather than a drag that carries nothing
    expect(drag).toContain('if (!prepared) { e.preventDefault(); return; }');
  });

  it('a file leaving does not reload the folder it left', () => {
    expect(panel).toContain("job.surfaceId === surfaceId && job.direction !== 'out'");
  });

  it('a draggable row keeps its press, because cancelling it cancels the browser drag', () => {
    expect(tree).toContain("onMouseDown={(e) => { if (draggable) keepPaneFocus(e); else e.preventDefault(); }}");
    expect(tree).toContain('draggable={draggable || undefined}');
  });
});
