import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { SurfaceRef, SurfaceId, PaneId, QuickLaunchProfile, ShellInfo } from '../../../shared/types';
import { useStore } from '../../store';
import { useT } from '../../i18n';
import { ShortcutAction, ShortcutBinding } from '../../store/settings-slice';
import { surfaceAgentState } from '../../store/agent-rollup';
import { IconAdd, IconSplit, IconSplitDown, IconClose, IconCaret, IconSurface, IconDuplicate, IconLock, IconSizeLock } from './icons';
import type { SurfaceDragPayload, SurfaceDragPreviewTarget } from './drag-preview-types';
import { parseSurfaceDragData } from './surface-drag-preview';
import { getSurfaceLabel } from './surface-label';
import { useBrowserTitleLookup, useOscTitleLookup } from './use-osc-title';
import StartupCommandDialog from './StartupCommandDialog';

interface SurfaceTabBarProps {
  paneId: PaneId;
  workspaceShell?: string;
  surfaces: SurfaceRef[];
  activeSurfaceIndex: number;
  onSelect: (index: number) => void;
  onClose: (surfaceId: SurfaceId) => void;
  /** Close every tab in this pane except the given one (tab context menu). */
  onCloseOthers?: (surfaceId: SurfaceId) => void;
  /** Close every tab positioned after the given one (tab context menu). */
  onCloseToRight?: (surfaceId: SurfaceId) => void;
  onNew: () => void;
  /** Open a copy of the active tab in this pane (`+` dropdown). */
  onDuplicate?: () => void;
  onNewTyped?: (type: 'terminal' | 'browser' | 'markdown' | 'prompts' | 'git') => void;
  /** Detected shells surfaced in the `+` caret dropdown (PR #43). */
  shells?: ShellInfo[];
  onNewShell?: (shell: ShellInfo) => void;
  /** Quick-launch profiles surfaced in the `+` caret dropdown (issue #32). */
  profiles?: QuickLaunchProfile[];
  onNewProfile?: (profile: QuickLaunchProfile) => void;
  onClosePane?: () => void;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
  onDropSurface?: (sourcePaneId: PaneId, surfaceId: SurfaceId, targetPaneId: PaneId) => void;
  onReorderSurface?: (surfaceId: SurfaceId, newIndex: number) => void;
  surfaceDrag?: SurfaceDragPayload | null;
  onSurfaceDragPreviewTarget?: (targetPaneId: PaneId, target: SurfaceDragPreviewTarget) => void;
  onClearSurfaceDragPreview?: () => void;
  onSurfaceDragStart?: (surfaceId: SurfaceId) => void;
  onSurfaceDragEnd?: () => void;
  isDragActive?: boolean;
  isFocused?: boolean;
  locked?: boolean;
  onToggleLock?: () => void;
  /** The size lock (#481), independent of `locked`. */
  sizeLocked?: boolean;
  onToggleSizeLock?: () => void;
}

function surfaceIcon(type: string, isAgent: boolean): React.ReactNode {
  return <IconSurface type={type} isAgent={isAgent} />;
}

export default function SurfaceTabBar({
  paneId,
  workspaceShell,
  surfaces,
  activeSurfaceIndex,
  onSelect,
  onClose,
  onCloseOthers,
  onCloseToRight,
  onNew,
  onDuplicate,
  onNewTyped,
  shells,
  onNewShell,
  profiles,
  onNewProfile,
  onClosePane,
  onSplitRight,
  onSplitDown,
  onDropSurface,
  onReorderSurface,
  surfaceDrag,
  onSurfaceDragPreviewTarget,
  onClearSurfaceDragPreview,
  onSurfaceDragStart,
  onSurfaceDragEnd,
  isDragActive,
  isFocused,
  locked,
  onToggleLock,
  sizeLocked,
  onToggleSizeLock,
}: SurfaceTabBarProps) {
  const t = useT();
  const [draggingSurfaceId, setDraggingSurfaceId] = useState<SurfaceId | null>(null);
  const [insertIndex, setInsertIndex] = useState<number | null>(null);
  const [renamingId, setRenamingId] = useState<SurfaceId | null>(null);
  const [renameValue, setRenameValue] = useState('');
  // Right-click tab context menu.
  const [ctxMenu, setCtxMenu] = useState<{ surfaceId: SurfaceId; x: number; y: number } | null>(null);
  // The surface whose startup commands are being edited (#284), if any.
  const [startupFor, setStartupFor] = useState<SurfaceId | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const ctxSurface = surfaces.find((s) => s.id === ctxMenu?.surfaceId);
  const ctxFilePath = ctxSurface?.type === 'markdown' ? ctxSurface.markdownFilePath
    : ctxSurface?.type === 'code' ? ctxSurface.codeFilePath : undefined;
  // Portal the menus so the tab bar's overflow cannot clip them.
  const [openMenu, setOpenMenu] = useState<'new' | 'layout' | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; right: number } | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  // Keep keyboard-selected and newly opened tabs reachable without moving
  // any ancestor (scrollIntoView also scrolls the workspace).
  useEffect(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    const reveal = () => {
      const tab = strip.children[activeSurfaceIndex] as HTMLElement | undefined;
      if (!tab) return;
      const box = strip.getBoundingClientRect();
      const item = tab.getBoundingClientRect();
      if (item.left < box.left) strip.scrollLeft -= box.left - item.left;
      else if (item.right > box.right) strip.scrollLeft += item.right - box.right;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    const active = strip.children[activeSurfaceIndex];
    // A label can grow after the tab is revealed: a page title arrives late.
    if (active) observer.observe(active);
    return () => observer.disconnect();
  }, [activeSurfaceIndex, surfaces.length]);
  useEffect(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || strip.scrollWidth <= strip.clientWidth) return;
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      const scale = event.deltaMode === 1 ? 28 : event.deltaMode === 2 ? strip.clientWidth : 1;
      strip.scrollLeft += delta * scale;
      event.preventDefault();
    };
    strip.addEventListener('wheel', wheel, { passive: false });
    return () => strip.removeEventListener('wheel', wheel);
  }, []);
  const newCaretRef = useRef<HTMLButtonElement>(null);
  const layoutCaretRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const agentMeta = useStore((state) => state.agentMeta);
  const activeWorkspaceId = useStore((state) => state.activeWorkspaceId);
  const renameSurface = useStore((state) => state.renameSurface);
  const surfaceProgress = useStore((state) => state.surfaceProgress);
  const getAgentMeta = (surfaceId: string) => agentMeta.get(surfaceId as any);
  // The OSC 0/2 title the pane's program set, when the tab has no name of its
  // own (issue #221). Gated on terminalPrefs.oscTitleTabs inside the hook.
  const oscTitleFor = useOscTitleLookup();
  const browserTitleFor = useBrowserTitleLookup();

  // Declared and detected agent state, so a blocked BACKGROUND tab is visible.
  // Precedence is not re-derived here — surfaceAgentState owns it, so the tab
  // bar and the sidebar can never disagree about whether a pane is blocked.
  const agentStates = useStore((state) => state.agentStates);
  const agentDetections = useStore((state) => state.agentDetections);
  const tabAgentState = (surfaceId: string): string | null =>
    surfaceAgentState(agentStates[surfaceId], agentDetections[surfaceId])?.state ?? null;

  // Live binding labels for control tooltips (issue #64): read from the store so
  // they stay in sync when the user remaps a shortcut in Settings → Keyboard.
  const shortcuts = useStore((state) => state.shortcuts);
  const bindingFor = (action: ShortcutAction): string => {
    const b: ShortcutBinding = shortcuts[action];
    if (!b.key) return t('settings.shortcutRecorder.unassigned', 'Unassigned');
    const parts: string[] = [];
    if (b.ctrl) parts.push('Ctrl');
    if (b.alt) parts.push('Alt');
    if (b.shift) parts.push('Shift');
    parts.push(b.key.length === 1 ? b.key.toUpperCase() : b.key);
    return parts.join('+');
  };

  useEffect(() => {
    if (!isDragActive) {
      setDraggingSurfaceId(null);
      setInsertIndex(null);
    }
  }, [isDragActive]);

  // Start rename for the active surface
  const startRename = useCallback(() => {
    const activeSurface = surfaces[activeSurfaceIndex];
    if (!activeSurface) return;
    setRenamingId(activeSurface.id);
    setRenameValue(activeSurface.customTitle || '');
  }, [surfaces, activeSurfaceIndex]);

  // Commit rename
  const commitRename = useCallback(() => {
    if (renamingId && activeWorkspaceId) {
      renameSurface(activeWorkspaceId, paneId, renamingId, renameValue.trim());
    }
    setRenamingId(null);
    setRenameValue('');
  }, [renamingId, activeWorkspaceId, paneId, renameValue, renameSurface]);

  // Cancel rename
  const cancelRename = useCallback(() => {
    setRenamingId(null);
    setRenameValue('');
  }, []);

  // Start rename for a specific surface (used by the tab context menu)
  const startRenameFor = useCallback((surfaceId: SurfaceId) => {
    const surface = surfaces.find((s) => s.id === surfaceId);
    if (!surface) return;
    setRenamingId(surface.id);
    setRenameValue(surface.customTitle || '');
  }, [surfaces]);

  // Dismiss the tab context menu on outside click, Escape, or viewport change.
  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = (e: MouseEvent) => {
      if (ctxMenuRef.current?.contains(e.target as Node)) return;
      setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCtxMenu(null); };
    const onViewportChange = () => setCtxMenu(null);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [ctxMenu]);

  // Listen for keyboard shortcut rename event (only when focused)
  useEffect(() => {
    if (!isFocused) return;
    const handler = () => startRename();
    document.addEventListener('wmux:rename-surface', handler);
    return () => document.removeEventListener('wmux:rename-surface', handler);
  }, [isFocused, startRename]);

  // Auto-focus rename input
  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  const toggleMenu = useCallback((menu: 'new' | 'layout', ref: React.RefObject<HTMLButtonElement | null>) => {
    if (openMenu === menu) { setOpenMenu(null); return; }
    const rect = ref.current?.getBoundingClientRect();
    if (rect) {
      setMenuPos({ top: rect.bottom + 2, right: Math.max(4, window.innerWidth - rect.right) });
    }
    setOpenMenu(menu);
  }, [openMenu]);

  // Close any open dropdown on outside click, Escape, or viewport change.
  // Clicks inside the menu or on either caret are ignored (the caret's own
  // onClick handles toggling).
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t)) return;
      if (newCaretRef.current?.contains(t)) return;
      if (layoutCaretRef.current?.contains(t)) return;
      setOpenMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenMenu(null); };
    const onViewportChange = () => setOpenMenu(null);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [openMenu]);

  const pickNew = useCallback((type: 'terminal' | 'browser' | 'markdown' | 'prompts' | 'git') => {
    setOpenMenu(null);
    if (onNewTyped) onNewTyped(type);
    else onNew();
  }, [onNewTyped, onNew]);

  const pickDuplicate = useCallback(() => {
    setOpenMenu(null);
    onDuplicate?.();
  }, [onDuplicate]);

  const pickShell = useCallback((shell: ShellInfo) => {
    setOpenMenu(null);
    onNewShell?.(shell);
  }, [onNewShell]);

  const pickProfile = useCallback((profile: QuickLaunchProfile) => {
    setOpenMenu(null);
    onNewProfile?.(profile);
  }, [onNewProfile]);

  const pickSplit = useCallback((dir: 'right' | 'down') => {
    setOpenMenu(null);
    if (dir === 'right') onSplitRight?.();
    else onSplitDown?.();
  }, [onSplitRight, onSplitDown]);

  const requestCenterPreview = useCallback(() => {
    if (surfaceDrag?.sourcePaneId !== paneId) {
      onSurfaceDragPreviewTarget?.(paneId, 'center');
    }
  }, [onSurfaceDragPreviewTarget, paneId, surfaceDrag]);

  // Read from the prop: dataTransfer.getData is empty during dragover.
  const refusesMoveIn = locked === true && surfaceDrag?.sourcePaneId !== paneId;

  // Always show tab bar (even for 1 surface — like browser tabs)
  return (
    <div
      className="surface-tab-bar"
      role="tablist"
      onDoubleClick={(e) => {
        if (e.button !== 0 || isDragActive || draggingSurfaceId) return;
        // Only bare strip space creates a tab; tabs keep double-click rename
        // and controls (including portalled menus) keep their own actions.
        if (e.target === e.currentTarget || e.target === tabsRef.current) onNew();
      }}
      onDragOver={(e) => {
        e.preventDefault();
        if (refusesMoveIn) {
          e.dataTransfer.dropEffect = 'none';
          return;
        }
        e.dataTransfer.dropEffect = 'move';
        requestCenterPreview();
      }}
      onDrop={(e) => {
        e.preventDefault();
        const savedInsertIndex = insertIndex;
        setInsertIndex(null);
        setDraggingSurfaceId(null);
        document.body.classList.remove('wmux-dragging');
        const data = e.dataTransfer.getData('application/wmux-surface');
        if (!data) {
          onSurfaceDragEnd?.();
          return;
        }
        try {
          const dragData = parseSurfaceDragData(data);
          if (!dragData) {
            onSurfaceDragEnd?.();
            return;
          }
          const { sourcePaneId, surfaceId } = dragData;
          if (sourcePaneId === paneId && onReorderSurface && savedInsertIndex !== null) {
            const currentIndex = surfaces.findIndex(s => s.id === surfaceId);
            const adjustedIndex = savedInsertIndex > currentIndex ? savedInsertIndex - 1 : savedInsertIndex;
            if (adjustedIndex !== currentIndex) {
              onReorderSurface(surfaceId as SurfaceId, adjustedIndex);
            }
          } else if (sourcePaneId !== paneId && onDropSurface) {
            onDropSurface(sourcePaneId as PaneId, surfaceId as SurfaceId, paneId);
          }
        } catch {
          onSurfaceDragEnd?.();
          return;
        }
        onSurfaceDragEnd?.();
      }}
      onDragLeave={() => {
        setInsertIndex(null);
        if (surfaceDrag?.sourcePaneId !== paneId) {
          onClearSurfaceDragPreview?.();
        }
      }}
    >
      <div ref={tabsRef} className="surface-tab-bar__tabs">
        {surfaces.map((surface, index) => {
          const isActive = index === activeSurfaceIndex;
          const agentMeta = getAgentMeta(surface.id);
          const isAgent = !!agentMeta;
          const isRenaming = renamingId === surface.id;
          const progress = surfaceProgress[surface.id];
          // A blocked agent in a BACKGROUND tab was invisible: the sidebar says
          // its workspace needs you, and nothing in the pane says which tab.
          const agentState = tabAgentState(surface.id);
          return (
            <div
              key={surface.id}
              className={[
                'surface-tab',
                isActive ? 'surface-tab--active' : '',
                draggingSurfaceId === surface.id ? 'surface-tab--dragging' : '',
                insertIndex === index ? 'surface-tab--insert-before' : '',
                insertIndex === index + 1 && index === surfaces.length - 1 ? 'surface-tab--insert-after' : '',
                isAgent ? 'surface-tab--agent' : '',
              ].filter(Boolean).join(' ')}
              data-agent-state={agentState ?? undefined}
              role="tab"
              aria-selected={isActive}
              onClick={() => onSelect(index)}
              onMouseDown={(e) => {
                // Autoscroll starts on press, before the middle-button auxclick.
                if (e.button === 1) e.preventDefault();
              }}
              onAuxClick={(e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                e.stopPropagation();
                onClose(surface.id);
              }}
              onDoubleClick={() => {
                setRenamingId(surface.id);
                setRenameValue(surface.customTitle || '');
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setCtxMenu({ surfaceId: surface.id, x: e.clientX, y: e.clientY });
              }}
              draggable={!isRenaming}
              onDragStart={(e) => {
                e.dataTransfer.setData(
                  'application/wmux-surface',
                  JSON.stringify({ sourcePaneId: paneId, surfaceId: surface.id })
                );
                e.dataTransfer.effectAllowed = 'move';
                setDraggingSurfaceId(surface.id);
                onSurfaceDragStart?.(surface.id);
                document.body.classList.add('wmux-dragging');
              }}
              onDragEnd={() => {
                setDraggingSurfaceId(null);
                setInsertIndex(null);
                onSurfaceDragEnd?.();
                document.body.classList.remove('wmux-dragging');
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (refusesMoveIn) {
                  e.dataTransfer.dropEffect = 'none';
                  return;
                }
                const rect = e.currentTarget.getBoundingClientRect();
                const midpoint = rect.left + rect.width / 2;
                const newInsertIndex = e.clientX < midpoint ? index : index + 1;
                setInsertIndex(newInsertIndex);
                requestCenterPreview();
              }}
            >
              <span className="surface-tab__icon">{surfaceIcon(surface.type, isAgent)}</span>
              {isRenaming ? (
                <input
                  ref={renameInputRef}
                  className="surface-tab__rename-input"
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') { commitRename(); e.stopPropagation(); }
                    if (e.key === 'Escape') { cancelRename(); e.stopPropagation(); }
                    e.stopPropagation();
                  }}
                  onBlur={commitRename}
                  onClick={(e) => e.stopPropagation()}
                  placeholder={getSurfaceLabel(surface, agentMeta?.label, workspaceShell, t, oscTitleFor(surface.id), browserTitleFor(surface.id))}
                />
              ) : (
                <span className={`surface-tab__label${surface.ephemeral ? ' surface-tab__label--ephemeral' : ''}`}>
                  {getSurfaceLabel(surface, agentMeta?.label, workspaceShell, t, oscTitleFor(surface.id), browserTitleFor(surface.id))}
                </span>
              )}
              {surfaces.length > 1 && !isRenaming && (
                <button
                  className="surface-tab__close"
                  aria-label={t('surfaceTab.close', 'Close')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose(surface.id);
                  }}
                  tabIndex={-1}
                >
                  <IconClose size={12} />
                </button>
              )}
              {progress && (
                <span
                  className={`surface-tab__progress surface-tab__progress--s${progress.state}`}
                  style={progress.state === 3 ? undefined : { width: `${progress.value}%` }}
                />
              )}
            </div>
          );
        })}
      </div>

      <div className="surface-tab-bar__cluster">
        {locked && (
          <button
            className="surface-tab-bar__ctl surface-tab-bar__ctl--lock"
            onClick={onToggleLock}
            tabIndex={-1}
            aria-label={t('surfaceTab.unlockPane', 'Unlock pane')}
            title={t('surfaceTab.lockedTooltip', 'Pane locked: agents and moved tabs can’t enter. Click to unlock.')}
          >
            <IconLock />
          </button>
        )}
        {sizeLocked && (
          <button
            className="surface-tab-bar__ctl surface-tab-bar__ctl--lock"
            onClick={onToggleSizeLock}
            tabIndex={-1}
            aria-label={t('surfaceTab.unlockSize', 'Unlock size')}
            title={t('surfaceTab.sizeLockedTooltip', 'Size locked: splits, dividers and layouts leave this pane as it is. Click to unlock.')}
          >
            <IconSizeLock />
          </button>
        )}
        {/* New (split-button): main click = default terminal, caret = type/shell/profile menu */}
        <div className="surface-tab-bar__group">
          <button
            className="surface-tab-bar__ctl surface-tab-bar__ctl--new"
            onClick={onNew}
            tabIndex={-1}
            title={t('surfaceTab.newTab', 'New terminal tab ({binding})').replace('{binding}', bindingFor('newSurface'))}
          >
            <IconAdd />
          </button>
          {onNewTyped && (
            <button
              ref={newCaretRef}
              className="surface-tab-bar__ctl surface-tab-bar__caret"
              onClick={() => toggleMenu('new', newCaretRef)}
              tabIndex={-1}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'new'}
              title={t('surfaceTab.newTabType', 'New tab type…')}
            >
              <IconCaret />
            </button>
          )}
        </div>

        {onSplitRight && (
          <button
            className="surface-tab-bar__ctl surface-tab-bar__ctl--layout"
            onClick={onSplitRight}
            disabled={sizeLocked === true}
            tabIndex={-1}
            aria-label={t('surfaceTab.splitRight', 'Split right')}
            title={t('surfaceTab.splitRightTooltip', 'Split right ({binding})').replace('{binding}', bindingFor('splitRight'))}
          >
            <IconSplit />
          </button>
        )}
        {onSplitDown && (
          <button
            className="surface-tab-bar__ctl surface-tab-bar__ctl--layout"
            onClick={onSplitDown}
            disabled={sizeLocked === true}
            tabIndex={-1}
            aria-label={t('surfaceTab.splitDown', 'Split down')}
            title={`${t('surfaceTab.splitDown', 'Split down')} (${bindingFor('splitDown')})`}
          >
            <IconSplitDown />
          </button>
        )}

        {(onSplitRight || onSplitDown) && (
          <button
            ref={layoutCaretRef}
            className="surface-tab-bar__ctl surface-tab-bar__caret surface-tab-bar__layout-menu"
            onClick={() => toggleMenu('layout', layoutCaretRef)}
            tabIndex={-1}
            aria-haspopup="menu"
            aria-expanded={openMenu === 'layout'}
            title={t('surfaceTab.splitLayout', 'Split layout…')}
          >
            <IconCaret />
          </button>
        )}

        {/* Close pane */}
        {onClosePane && (
          <button
            className="surface-tab-bar__ctl surface-tab-bar__ctl--close"
            onClick={onClosePane}
            tabIndex={-1}
            title={t('surfaceTab.closePane', 'Close pane ({binding})').replace('{binding}', bindingFor('closeSurfaceOrPane'))}
          >
            <IconClose />
          </button>
        )}
      </div>

      {openMenu && menuPos && createPortal(
        <div
          ref={menuRef}
          className="surface-tab-menu"
          role="menu"
          style={{ position: 'fixed', top: menuPos.top, right: menuPos.right }}
        >
          {openMenu === 'new' ? (
            <>
              {onDuplicate && (
                <>
                  <button role="menuitem" onClick={pickDuplicate}>
                    <span className="surface-tab-menu__icon"><IconDuplicate /></span> {t('surfaceTab.duplicateTab', 'Duplicate tab')}
                  </button>
                  <div className="surface-tab-menu__sep" role="separator" />
                </>
              )}
              {shells && shells.length > 0 ? (
                <>
                  {shells.map((shell) => (
                    <button key={shell.command} role="menuitem" onClick={() => pickShell(shell)}>
                      <span className="surface-tab-menu__icon">{surfaceIcon('terminal', false)}</span> {shell.name}
                    </button>
                  ))}
                  <div className="surface-tab-menu__sep" role="separator" />
                </>
              ) : (
                <button role="menuitem" onClick={() => pickNew('terminal')}>
                  <span className="surface-tab-menu__icon">{surfaceIcon('terminal', false)}</span> {t('surfaceLabel.terminal', 'Terminal')}
                </button>
              )}
              <button role="menuitem" onClick={() => pickNew('browser')}>
                <span className="surface-tab-menu__icon">{surfaceIcon('browser', false)}</span> {t('surfaceLabel.browser', 'Browser')}
              </button>
              <button role="menuitem" onClick={() => pickNew('markdown')}>
                <span className="surface-tab-menu__icon">{surfaceIcon('markdown', false)}</span> {t('surfaceLabel.markdown', 'Markdown')}
              </button>
              <button role="menuitem" onClick={() => pickNew('prompts')}>
                <span className="surface-tab-menu__icon">{surfaceIcon('prompts', false)}</span> {t('surfaceLabel.prompts', 'Prompts')}
              </button>
              <button role="menuitem" onClick={() => pickNew('git')}>
                <span className="surface-tab-menu__icon">{surfaceIcon('git', false)}</span> {t('surfaceLabel.git', 'Git')}
              </button>
              {profiles && profiles.length > 0 && (
                <>
                  <div className="surface-tab-menu__sep" role="separator" />
                  {profiles.map((profile) => (
                    <button
                      key={profile.id}
                      role="menuitem"
                      className="surface-tab-menu__profile"
                      onClick={() => pickProfile(profile)}
                      title={profile.source === 'project'
                        ? t('surfaceTab.profileProject', 'Project profile (.wmux.json)')
                        : t('surfaceTab.profileGlobal', 'Global profile')}
                    >
                      <span className="surface-tab-menu__icon">
                        {profile.icon || surfaceIcon(profile.type, false)}
                      </span>
                      <span className="surface-tab-menu__profile-name">{profile.name}</span>
                      {profile.source === 'project' && (
                        <span className="surface-tab-menu__badge">{t('surfaceTab.profileBadge', 'project')}</span>
                      )}
                    </button>
                  ))}
                </>
              )}
            </>
          ) : (
            <>
              {onSplitRight && (
                <button role="menuitem" disabled={sizeLocked === true} onClick={() => pickSplit('right')}>
                  <span className="surface-tab-menu__icon"><IconSplit size={15} /></span>
                  {t('surfaceTab.splitRight', 'Split right')}
                  <span className="surface-tab-menu__kbd">{bindingFor('splitRight')}</span>
                </button>
              )}
              {onSplitDown && (
                <button role="menuitem" disabled={sizeLocked === true} onClick={() => pickSplit('down')}>
                  <span className="surface-tab-menu__icon"><IconSplitDown size={15} /></span>
                  {t('surfaceTab.splitDown', 'Split down')}
                  <span className="surface-tab-menu__kbd">{bindingFor('splitDown')}</span>
                </button>
              )}
            </>
          )}
        </div>,
        document.body,
      )}

      {ctxMenu && createPortal(
        <div
          ref={ctxMenuRef}
          className="ctx-menu"
          role="menu"
          style={{
            left: Math.min(ctxMenu.x, window.innerWidth - 200),
            top: Math.min(ctxMenu.y, window.innerHeight - 150),
          }}
        >
          <div
            className="ctx-menu__item"
            role="menuitem"
            onClick={() => { startRenameFor(ctxMenu.surfaceId); setCtxMenu(null); }}
          >
            {t('surfaceTab.rename', 'Rename')}
          </div>
          {ctxFilePath && (
            <div
              className="ctx-menu__item"
              role="menuitem"
              tabIndex={0}
              title={ctxFilePath}
              onClick={() => {
                window.wmux?.clipboard?.writeText?.(ctxFilePath)?.catch(() => { /* ignore, as in CodePane */ });
                setCtxMenu(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  e.currentTarget.click();
                }
              }}
            >
              {t('surfaceTab.copyPath', 'Copy full path')}
            </div>
          )}
          {surfaces.find((s) => s.id === ctxMenu.surfaceId)?.type === 'terminal' && (
            <div
              className="ctx-menu__item"
              role="menuitem"
              onClick={() => { setStartupFor(ctxMenu.surfaceId); setCtxMenu(null); }}
            >
              {t('surfaceTab.startupCommand', 'Startup command…')}
            </div>
          )}
          {onToggleLock && (
            <div
              className="ctx-menu__item"
              role="menuitem"
              onClick={() => { onToggleLock(); setCtxMenu(null); }}
            >
              {locked ? t('surfaceTab.unlockPane', 'Unlock pane') : t('surfaceTab.lockPane', 'Lock pane')}
            </div>
          )}
          {onToggleSizeLock && (
            <div
              className="ctx-menu__item"
              role="menuitem"
              onClick={() => { onToggleSizeLock(); setCtxMenu(null); }}
            >
              {sizeLocked ? t('surfaceTab.unlockSize', 'Unlock size') : t('surfaceTab.lockSize', 'Lock size')}
            </div>
          )}
          <div className="ctx-menu__separator" />
          <div
            className="ctx-menu__item ctx-menu__item--danger"
            role="menuitem"
            onClick={() => { onClose(ctxMenu.surfaceId); setCtxMenu(null); }}
          >
            {t('surfaceTab.close', 'Close')}
          </div>
          {surfaces.length > 1 && (
            <div
              className="ctx-menu__item ctx-menu__item--danger"
              role="menuitem"
              onClick={() => { onCloseOthers?.(ctxMenu.surfaceId); setCtxMenu(null); }}
            >
              {t('surfaceTab.closeOthers', 'Close others')}
            </div>
          )}
          {surfaces.findIndex((s) => s.id === ctxMenu.surfaceId) < surfaces.length - 1 && (
            <div
              className="ctx-menu__item ctx-menu__item--danger"
              role="menuitem"
              onClick={() => { onCloseToRight?.(ctxMenu.surfaceId); setCtxMenu(null); }}
            >
              {t('surfaceTab.closeToRight', 'Close to the right')}
            </div>
          )}
        </div>,
        document.body,
      )}
      {startupFor && <StartupCommandDialog surfaceId={startupFor} onClose={() => setStartupFor(null)} />}
    </div>
  );
}
