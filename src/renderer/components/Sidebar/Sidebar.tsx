import React, { useState, useCallback, useEffect } from 'react';
import SplitDivider from '../SplitPane/SplitDivider';
import { WorkspaceInfo, WorkspaceId, PaneId } from '../../../shared/types';
import WorkspaceRow from './WorkspaceRow';
import SidebarResizeHandle from './SidebarResizeHandle';
import WorkspaceContextMenu from './WorkspaceContextMenu';
import SessionMenu from './SessionMenu';
import NewWorkspaceButton from './NewWorkspaceButton';
import NewWorktreeModal from './NewWorktreeModal';
import OrchestrationPanel from './OrchestrationPanel';
import AgentRosterBanner from './AgentRosterBanner';
import type { AgentRosterEntry } from '../../store/agent-rollup';
import { DropEdge, edgeForListPointer, edgeForPointer, reorderByDrop } from './reorder';
import { keepPaneFocus } from './keep-pane-focus';
import ErrorBoundary from '../ErrorBoundary';
import { useStore } from '../../store';
import { canSleepWorkspace } from '../../store/workspace-slice';
import { sidebarTextScale } from '../../store/settings-slice';
import { useT } from '../../i18n';
import { getStoredWorkspaceLabel } from '../SplitPane/use-osc-title';
import '../../styles/sidebar.css';
import '../../styles/trace.css';

interface ContextMenuState {
  x: number;
  y: number;
  workspaceId: WorkspaceId;
}

interface SidebarProps {
  dockedPanel?: React.ReactNode;
  workspaces: WorkspaceInfo[];
  activeWorkspaceId: WorkspaceId | null;
  sidebarWidth: number;
  onWidthChange: (newWidth: number) => void;
  onSelect: (id: WorkspaceId) => void;
  onClose: (id: WorkspaceId) => void;
  onCreate: () => void;
  /** A workspace from one saved layout, picked in the `+` caret menu. */
  onCreateFromLayout: (layoutId: string) => void;
  /** Open Settings on the Workspace tab, where saved layouts are managed. */
  onManageLayouts: () => void;
  onRename: (id: WorkspaceId, title: string) => void;
  onReorder: (ids: WorkspaceId[]) => void;
  onUpdateMetadata: (id: WorkspaceId, partial: Partial<WorkspaceInfo>) => void;
  hookActivity?: Record<string, { lastTool: string; toolCount: number; lastSeen: number }>;
  claudeActivity?: Record<string, any>;
  /** surfaceId → declared agent state (issue #128). */
  agentStates?: Record<string, any>;
  onSaveSession?: (name: string) => void;
  onLoadSession?: (name: string) => void;
  onCollapse?: () => void;
  onFocusAgentPane?: (wsId: WorkspaceId, paneId: PaneId) => void;
  /** Jump to one agent — selects its workspace AND raises its tab. */
  onFocusAgent?: (entry: AgentRosterEntry) => void;
  onOpenAgentNavigator?: () => void;
}

export default function Sidebar({
  dockedPanel,
  workspaces,
  activeWorkspaceId,
  sidebarWidth,
  onWidthChange,
  onSelect,
  onClose,
  onCreate,
  onCreateFromLayout,
  onManageLayouts,
  onRename,
  onReorder,
  onUpdateMetadata,
  hookActivity,
  claudeActivity,
  agentStates,
  onSaveSession,
  onLoadSession,
  onCollapse,
  onFocusAgentPane,
  onFocusAgent,
  onOpenAgentNavigator,
}: SidebarProps) {
  const t = useT();
  const rawPanelRatio = useStore((s) => s.workspacePrefs?.explorerSidebarRatio ?? 0.45);
  const panelRatio = Number.isFinite(rawPanelRatio) ? Math.max(0.15, Math.min(0.75, rawPanelRatio)) : 0.45;
  const textScale = useStore((s) => sidebarTextScale(s.sidebarPrefs.textScale));
  const [draggedId, setDraggedId] = useState<WorkspaceId | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: WorkspaceId; edge: DropEdge } | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [sessionMenuMode, setSessionMenuMode] = useState<'load' | 'save' | null>(null);
  const [showWorktreeModal, setShowWorktreeModal] = useState(false);
  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);

  // ── Orchestration IPC subscription ──────────────────────────────────────
  // Main process pushes wmux-orchestrator state.json updates; we mirror them
  // in the Zustand store so OrchestrationPanel re-renders on each change.
  useEffect(() => {
    const setOrchestration = useStore.getState().setOrchestration;
    const clearOrchestration = useStore.getState().clearOrchestration;
    const api = (window as any).wmux?.orchestration;
    if (!api) return;
    const offUpdate = api.onUpdate?.((state: any) => {
      if (state) setOrchestration(state);
    });
    const offClear = api.onClear?.(() => {
      clearOrchestration();
    });
    return () => {
      offUpdate?.();
      offClear?.();
    };
  }, []);

  // ── Resize ───────────────────────────────────────────────────────────────
  const handleResizeDelta = useCallback(
    (delta: number) => {
      const proposed = sidebarWidth + delta;
      // Dragging below 80px auto-collapses
      if (proposed < 80) {
        onCollapse?.();
        return;
      }
      const newWidth = Math.min(600, Math.max(140, proposed));
      onWidthChange(newWidth);
    },
    [sidebarWidth, onWidthChange, onCollapse],
  );

  // ── Drag-and-drop ────────────────────────────────────────────────────────
  const handleDragStart = useCallback((e: React.DragEvent, id: WorkspaceId) => {
    setDraggedId(id);
    e.dataTransfer.effectAllowed = 'move';
  }, []);

  // The marker follows the pointer's half of the row, not the drag direction —
  // see ./reorder.ts for why the direction-derived version was wrong downwards
  // (issue #124).
  const handleDragOver = useCallback((e: React.DragEvent, id: WorkspaceId) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (id === draggedId) {
      setDropTarget(null);
      return;
    }
    const edge = edgeForPointer(e.clientY, e.currentTarget.getBoundingClientRect());
    setDropTarget((prev) => (prev?.id === id && prev.edge === edge ? prev : { id, edge }));
  }, [draggedId]);

  const handleDrop = useCallback(
    (e: React.DragEvent, targetId: WorkspaceId) => {
      e.preventDefault();
      const edge = dropTarget?.id === targetId
        ? dropTarget.edge
        : edgeForPointer(e.clientY, e.currentTarget.getBoundingClientRect());

      if (draggedId) {
        const reordered = reorderByDrop(workspaces.map((w) => w.id), draggedId, targetId, edge);
        if (reordered) onReorder(reordered);
      }

      setDraggedId(null);
      setDropTarget(null);
    },
    [draggedId, dropTarget, workspaces, onReorder],
  );

  const handleDragEnd = useCallback(() => {
    setDraggedId(null);
    setDropTarget(null);
  }, []);

  // The list's own half of the drag (#330): a pointer below the last row, in
  // the padding or in a gap between rows is over no row, so nothing accepted the
  // drag and the drop was refused — "move to the end" silently did nothing. A row
  // that handled the event has already called preventDefault, so this only acts
  // on what fell through, and maps it onto the nearest row edge.
  const listDropTarget = useCallback((e: React.DragEvent): { id: WorkspaceId; edge: DropEdge } | null => {
    const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-workspace-id]')).map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.dataset.workspaceId as WorkspaceId, top: r.top, height: r.height };
    });
    return edgeForListPointer(e.clientY, rows);
  }, []);

  const handleListDragOver = useCallback((e: React.DragEvent) => {
    if (e.defaultPrevented || !draggedId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const target = listDropTarget(e);
    if (!target || target.id === draggedId) {
      setDropTarget(null);
      return;
    }
    setDropTarget((prev) => (prev?.id === target.id && prev.edge === target.edge ? prev : target));
  }, [draggedId, listDropTarget]);

  const handleListDrop = useCallback((e: React.DragEvent) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
    const target = listDropTarget(e);
    if (draggedId && target) {
      const reordered = reorderByDrop(workspaces.map((w) => w.id), draggedId, target.id, target.edge);
      if (reordered) onReorder(reordered);
    }
    setDraggedId(null);
    setDropTarget(null);
  }, [draggedId, listDropTarget, workspaces, onReorder]);

  // Leaving the list entirely retires the marker; without this it lingers on
  // the last row hovered while the pointer is somewhere else.
  const handleListDragLeave = useCallback((e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null);
  }, []);

  // ── Context menu ─────────────────────────────────────────────────────────
  const handleContextMenu = useCallback((e: React.MouseEvent, id: WorkspaceId) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, workspaceId: id });
  }, []);

  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  // ── Pin/unpin from context menu ──────────────────────────────────────────
  const handlePin = useCallback(
    (id: WorkspaceId) => {
      const ws = workspaces.find((w) => w.id === id);
      if (ws) onUpdateMetadata(id, { pinned: !ws.pinned });
    },
    [workspaces, onUpdateMetadata],
  );

  // ── Save as layout preset from context menu (#329) ───────────────────────
  // The RIGHT-CLICKED workspace, not the active one, suggested under its own
  // name; the dialog captures the id, so nothing changes until Save.
  const handleSaveAsLayout = useCallback(
    (id: WorkspaceId) => {
      const ws = workspaces.find((w) => w.id === id);
      if (ws) useStore.getState().requestLayoutSave(getStoredWorkspaceLabel(ws), id);
    },
    [workspaces],
  );

  // ── Color from context menu ──────────────────────────────────────────────
  const handleSetColor = useCallback(
    (id: WorkspaceId, color: string | null) => {
      onUpdateMetadata(id, { customColor: color ?? undefined });
    },
    [onUpdateMetadata],
  );

  // ── Status override from context menu (issue #81) ───────────────────────
  const handleSetStatusOverride = useCallback(
    (id: WorkspaceId, override: 'running' | 'idle' | null) => {
      onUpdateMetadata(id, { statusOverride: override ?? undefined });
    },
    [onUpdateMetadata],
  );

  // ── Sleep / wake from context menu (#504) ────────────────────────────────
  const handleToggleSleep = useCallback((id: WorkspaceId) => {
    const { workspaces: current, sleepWorkspace, wakeWorkspace } = useStore.getState();
    if (current.find((w) => w.id === id)?.asleep) wakeWorkspace(id);
    else void sleepWorkspace(id);
  }, []);
  const contextWorkspace = contextMenu && workspaces.find((w) => w.id === contextMenu.workspaceId);

  // ── Move helpers ─────────────────────────────────────────────────────────
  const handleMoveUp = useCallback(
    (id: WorkspaceId) => {
      const ids = workspaces.map((w) => w.id);
      const idx = ids.indexOf(id);
      if (idx <= 0) return;
      const reordered = [...ids];
      [reordered[idx - 1], reordered[idx]] = [reordered[idx], reordered[idx - 1]];
      onReorder(reordered);
    },
    [workspaces, onReorder],
  );

  const handleMoveDown = useCallback(
    (id: WorkspaceId) => {
      const ids = workspaces.map((w) => w.id);
      const idx = ids.indexOf(id);
      if (idx === -1 || idx >= ids.length - 1) return;
      const reordered = [...ids];
      [reordered[idx], reordered[idx + 1]] = [reordered[idx + 1], reordered[idx]];
      onReorder(reordered);
    },
    [workspaces, onReorder],
  );

  const handleMoveToTop = useCallback(
    (id: WorkspaceId) => {
      const ids = workspaces.map((w) => w.id);
      const idx = ids.indexOf(id);
      if (idx <= 0) return;
      const reordered = [id, ...ids.filter((i) => i !== id)];
      onReorder(reordered);
    },
    [workspaces, onReorder],
  );

  // ── Mark as read/unread ──────────────────────────────────────────────────
  const handleMarkRead = useCallback(
    (id: WorkspaceId) => {
      onUpdateMetadata(id, { unreadCount: 0 });
    },
    [onUpdateMetadata],
  );

  const handleMarkUnread = useCallback(
    (id: WorkspaceId) => {
      const ws = workspaces.find((w) => w.id === id);
      if (ws && ws.unreadCount === 0) {
        onUpdateMetadata(id, { unreadCount: 1 });
      }
    },
    [workspaces, onUpdateMetadata],
  );

  // ── Close other workspaces ───────────────────────────────────────────────
  const handleCloseOthers = useCallback(
    (id: WorkspaceId) => {
      workspaces
        .filter((w) => w.id !== id)
        .forEach((w) => onClose(w.id));
    },
    [workspaces, onClose],
  );

  return (
    <div
      className="sidebar"
      // The custom property, not a `zoom`: zoom would scale the resizable
      // width and every icon too, while #319 asks for the TEXT only.
      style={{ width: sidebarWidth, '--sidebar-text-scale': textScale } as React.CSSProperties}
      onMouseDown={keepPaneFocus}
    >
      <ErrorBoundary label="agent-roster" silent>
        <AgentRosterBanner onFocusAgent={onFocusAgent} onOpenNavigator={onOpenAgentNavigator} />
      </ErrorBoundary>

      <ErrorBoundary label="orchestration" silent>
        <OrchestrationPanel />
      </ErrorBoundary>

      <div
        className="sidebar__list"
        onDragOver={handleListDragOver}
        onDrop={handleListDrop}
        onDragLeave={handleListDragLeave}
        onDoubleClick={(e) => {
          // Empty list space only — never a row, its controls, or a drag.
          if (e.button === 0 && e.target === e.currentTarget && !draggedId) onCreate();
        }}
      >
        {workspaces.map((ws) => (
          <WorkspaceRow
            key={ws.id}
            workspace={ws}
            isActive={ws.id === activeWorkspaceId}
            onSelect={() => onSelect(ws.id)}
            onClose={() => onClose(ws.id)}
            onRename={(newTitle) => onRename(ws.id, newTitle)}
            onContextMenu={(e) => handleContextMenu(e, ws.id)}
            draggable
            onDragStart={(e) => handleDragStart(e, ws.id)}
            onDragOver={(e) => handleDragOver(e, ws.id)}
            onDrop={(e) => handleDrop(e, ws.id)}
            onDragEnd={handleDragEnd}
            dropEdge={dropTarget?.id === ws.id ? dropTarget.edge : null}
            hookActivity={hookActivity}
            claudeActivity={claudeActivity}
            agentStates={agentStates}
            onFocusAgentPane={(paneId) => onFocusAgentPane?.(ws.id, paneId)}
          />
        ))}
      </div>

      <div className="sidebar__footer">
        <button
          className="sidebar__footer-btn"
          onClick={() => setSessionMenuMode(sessionMenuMode === 'save' ? null : 'save')}
          title={t('sidebar.saveSession', 'Save session')}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M2 1a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V4.414A1 1 0 0 0 14.707 4L12 1.293A1 1 0 0 0 11.586 1H2zm0 1h1v3.5a.5.5 0 0 0 .5.5h7a.5.5 0 0 0 .5-.5V2h.586L14 4.414V14H2V2zm3 0v3h5V2H5zm3 7a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>
        </button>
        <button
          className="sidebar__footer-btn"
          onClick={() => setSessionMenuMode(sessionMenuMode === 'load' ? null : 'load')}
          title={t('sidebar.loadSession', 'Load session')}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M1 3.5A1.5 1.5 0 0 1 2.5 2h2.764c.958 0 1.76.56 2.311 1.184C7.985 3.648 8.48 4 9 4h4.5A1.5 1.5 0 0 1 15 5.5v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 12.5v-9zM2.5 3a.5.5 0 0 0-.5.5V6h12v-.5a.5.5 0 0 0-.5-.5H9c-.964 0-1.71-.572-2.331-1.184C6.268 3.394 5.762 3 5.264 3H2.5zM14 7H2v5.5a.5.5 0 0 0 .5.5h11a.5.5 0 0 0 .5-.5V7z"/></svg>
        </button>
        <NewWorkspaceButton
          onCreate={onCreate}
          onCreateFromLayout={onCreateFromLayout}
          onManageLayouts={onManageLayouts}
          onNewWorktree={() => setShowWorktreeModal(true)}
        />
        {sessionMenuMode && (
          <SessionMenu
            mode={sessionMenuMode}
            onSelect={(name) => {
              if (sessionMenuMode === 'save') onSaveSession?.(name);
              else onLoadSession?.(name);
              setSessionMenuMode(null);
            }}
            onClose={() => setSessionMenuMode(null)}
          />
        )}
      </div>

      <SidebarResizeHandle onWidthChange={handleResizeDelta} />
      {dockedPanel && <>
        <SplitDivider direction="vertical" onRatioChange={(delta) => {
          useStore.getState().setWorkspacePrefs({ explorerSidebarRatio: Math.max(0.15, Math.min(0.75, panelRatio - delta)) });
        }} />
        <div className="sidebar__docked" style={{ height: `${panelRatio * 100}%`, flexShrink: 0, minHeight: 0, overflow: 'hidden' }}>
          {dockedPanel}
        </div>
      </>}

      {contextMenu && (
        <WorkspaceContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          workspaceId={contextMenu.workspaceId}
          workspace={workspaces.find((w) => w.id === contextMenu.workspaceId)!}
          onClose={closeContextMenu}
          onPin={handlePin}
          onRename={onRename}
          onSaveAsLayout={handleSaveAsLayout}
          onSetColor={handleSetColor}
          onSetStatusOverride={handleSetStatusOverride}
          onToggleSleep={contextWorkspace?.asleep || canSleepWorkspace(workspaces, activeWorkspaceId, contextMenu.workspaceId)
            ? handleToggleSleep : undefined}
          onMoveUp={handleMoveUp}
          onMoveDown={handleMoveDown}
          onMoveToTop={handleMoveToTop}
          onCloseWorkspace={(id) => { onClose(id); closeContextMenu(); }}
          onCloseOthers={(id) => { handleCloseOthers(id); closeContextMenu(); }}
          onMarkRead={handleMarkRead}
          onMarkUnread={handleMarkUnread}
        />
      )}

      {showWorktreeModal && (
        <NewWorktreeModal
          onClose={() => setShowWorktreeModal(false)}
          cwd={activeWorkspace?.cwd}
        />
      )}
    </div>
  );
}
