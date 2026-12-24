import React, { useEffect, useRef, useState, useCallback } from 'react';
import ReactDOM from 'react-dom';
import { WorkspaceInfo, WorkspaceId } from '../../../shared/types';
import { useT } from '../../i18n';
import type { TranslationKey } from '../../i18n';
import { useWorkspaceLabel } from '../SplitPane/use-osc-title';

interface WorkspaceContextMenuProps {
  x: number;
  y: number;
  workspaceId: WorkspaceId;
  workspace: WorkspaceInfo;
  onClose: () => void;
  onPin: (id: WorkspaceId) => void;
  onRename: (id: WorkspaceId, title: string) => void;
  /** Open the layout-preset naming dialog for this workspace (#329). */
  onSaveAsLayout: (id: WorkspaceId) => void;
  onSetColor: (id: WorkspaceId, color: string | null) => void;
  onSetStatusOverride: (id: WorkspaceId, override: 'running' | 'idle' | null) => void;
  /** Sleep or wake (#504); absent when this workspace cannot sleep. */
  onToggleSleep?: (id: WorkspaceId) => void;
  onMoveUp: (id: WorkspaceId) => void;
  onMoveDown: (id: WorkspaceId) => void;
  onMoveToTop: (id: WorkspaceId) => void;
  onCloseWorkspace: (id: WorkspaceId) => void;
  onCloseOthers: (id: WorkspaceId) => void;
  onMarkRead: (id: WorkspaceId) => void;
  onMarkUnread: (id: WorkspaceId) => void;
}

const COLOR_PRESETS: Array<{ labelKey: TranslationKey; fallback: string; value: string }> = [
  { labelKey: 'workspaceColor.red', fallback: 'Red', value: '#C0392B' },
  { labelKey: 'workspaceColor.crimson', fallback: 'Crimson', value: '#922B21' },
  { labelKey: 'workspaceColor.orange', fallback: 'Orange', value: '#A04000' },
  { labelKey: 'workspaceColor.amber', fallback: 'Amber', value: '#7D6608' },
  { labelKey: 'workspaceColor.olive', fallback: 'Olive', value: '#4A5C18' },
  { labelKey: 'workspaceColor.green', fallback: 'Green', value: '#196F3D' },
  { labelKey: 'workspaceColor.teal', fallback: 'Teal', value: '#006B6B' },
  { labelKey: 'workspaceColor.aqua', fallback: 'Aqua', value: '#0E6B8C' },
  { labelKey: 'workspaceColor.blue', fallback: 'Blue', value: '#1565C0' },
  { labelKey: 'workspaceColor.navy', fallback: 'Navy', value: '#1A5276' },
  { labelKey: 'workspaceColor.indigo', fallback: 'Indigo', value: '#283593' },
  { labelKey: 'workspaceColor.purple', fallback: 'Purple', value: '#6A1B9A' },
  { labelKey: 'workspaceColor.magenta', fallback: 'Magenta', value: '#AD1457' },
  { labelKey: 'workspaceColor.rose', fallback: 'Rose', value: '#880E4F' },
  { labelKey: 'workspaceColor.brown', fallback: 'Brown', value: '#7B3F00' },
  { labelKey: 'workspaceColor.charcoal', fallback: 'Charcoal', value: '#3E4B5E' },
];

export default function WorkspaceContextMenu({
  x,
  y,
  workspaceId,
  workspace,
  onClose,
  onPin,
  onRename,
  onSaveAsLayout,
  onSetColor,
  onSetStatusOverride,
  onToggleSleep,
  onMoveUp,
  onMoveDown,
  onMoveToTop,
  onCloseWorkspace,
  onCloseOthers,
  onMarkRead,
  onMarkUnread,
}: WorkspaceContextMenuProps) {
  const t = useT();
  const menuRef = useRef<HTMLDivElement>(null);
  const [renaming, setRenaming] = useState(false);
  // Starts from what the sidebar shows; see WorkspaceRow for why an untouched
  // field must not count as a rename.
  const workspaceLabel = useWorkspaceLabel(workspace);
  const [renameValue, setRenameValue] = useState(workspaceLabel);
  const renameStartRef = useRef(workspaceLabel);
  const [showColorSubmenu, setShowColorSubmenu] = useState(false);
  const [showStatusSubmenu, setShowStatusSubmenu] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);

  // Close on outside click or Escape
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const handleMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [onClose]);

  // Auto-focus rename input when renaming
  useEffect(() => {
    if (renaming && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renaming]);

  // Clamp menu position so it doesn't go off-screen
  const viewW = window.innerWidth;
  const viewH = window.innerHeight;
  const menuW = 220;
  const menuH = 300; // approximate
  const clampedX = Math.min(x, viewW - menuW - 8);
  const clampedY = Math.min(y, viewH - menuH - 8);

  const handleRenameSubmit = useCallback(() => {
    const trimmed = renameValue.trim();
    if (trimmed && renameValue !== renameStartRef.current) {
      onRename(workspaceId, trimmed);
    }
    setRenaming(false);
    onClose();
  }, [renameValue, workspaceId, onRename, onClose]);

  const handleRenameKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') handleRenameSubmit();
    if (e.key === 'Escape') {
      setRenaming(false);
      onClose();
    }
  };

  const statusChoice = (label: string, value: 'running' | 'idle' | null) => {
    const selected = (workspace.statusOverride ?? null) === value;
    return (
      <div
        className="ctx-menu__item"
        onClick={() => { onSetStatusOverride(workspaceId, value); onClose(); }}
        role="menuitemradio"
        aria-checked={selected}
      >
        {selected ? '● ' : '○ '}{label}
      </div>
    );
  };

  const item = (label: string, action: () => void, danger = false) => (
    <div
      className={`ctx-menu__item${danger ? ' ctx-menu__item--danger' : ''}`}
      onClick={() => { action(); onClose(); }}
      role="menuitem"
    >
      {label}
    </div>
  );

  const menu = (
    <div
      ref={menuRef}
      className="ctx-menu"
      style={{ left: clampedX, top: clampedY }}
      role="menu"
    >
      {/* Pin / Unpin */}
      {item(workspace.pinned ? t('ctx.unpin') : t('ctx.pin'), () => onPin(workspaceId))}

      {/* Rename */}
      {renaming ? (
        <div className="ctx-menu__rename-row">
          <input
            ref={renameInputRef}
            className="ctx-menu__rename-input"
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={handleRenameKeyDown}
            onBlur={handleRenameSubmit}
          />
        </div>
      ) : (
        <div
          className="ctx-menu__item"
          onClick={() => {
            renameStartRef.current = workspaceLabel;
            setRenameValue(workspaceLabel);
            setRenaming(true);
          }}
          role="menuitem"
        >
          {t('ctx.rename')}
        </div>
      )}

      {/* Save as layout preset (#329) */}
      {item(t('ctx.saveAsLayout', 'Save as Layout Preset…'), () => onSaveAsLayout(workspaceId))}

      <div className="ctx-menu__separator" />

      {/* Color submenu */}
      <div
        className="ctx-menu__item ctx-menu__item--has-sub"
        onMouseEnter={() => setShowColorSubmenu(true)}
        onMouseLeave={() => setShowColorSubmenu(false)}
        role="menuitem"
        aria-haspopup="true"
      >
        {t('ctx.color')} ▶
        {showColorSubmenu && (
          <div className="ctx-menu__submenu">
            <div
              className="ctx-menu__color-item ctx-menu__color-item--clear"
              onClick={() => { onSetColor(workspaceId, null); onClose(); }}
              role="menuitem"
            >
              {t('ctx.clearColor')}
            </div>
            <div className="ctx-menu__swatches">
              {COLOR_PRESETS.map((c) => (
                <div
                  key={c.value}
                  className="ctx-menu__swatch"
                  style={{ backgroundColor: c.value }}
                  title={t(c.labelKey, c.fallback)}
                  onClick={() => { onSetColor(workspaceId, c.value); onClose(); }}
                  role="menuitem"
                />
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Status override submenu (issue #81) — manually pin the sidebar
          status when auto-detection misreads the tool (e.g. an idling TUI
          keeps the shell in "running"). */}
      <div
        className="ctx-menu__item ctx-menu__item--has-sub"
        onMouseEnter={() => setShowStatusSubmenu(true)}
        onMouseLeave={() => setShowStatusSubmenu(false)}
        role="menuitem"
        aria-haspopup="true"
      >
        {t('ctx.status')} ▶
        {showStatusSubmenu && (
          <div className="ctx-menu__submenu">
            {statusChoice(t('ctx.statusAuto'), null)}
            {statusChoice(t('ctx.statusRunning'), 'running')}
            {statusChoice(t('ctx.statusIdle'), 'idle')}
          </div>
        )}
      </div>

      <div className="ctx-menu__separator" />

      {/* Move */}
      {item(t('ctx.moveUp'), () => onMoveUp(workspaceId))}
      {item(t('ctx.moveDown'), () => onMoveDown(workspaceId))}
      {item(t('ctx.moveTop'), () => onMoveToTop(workspaceId))}

      <div className="ctx-menu__separator" />

      {/* Sleep / wake (#504) */}
      {onToggleSleep && item(
        workspace.asleep ? t('ctx.wake', 'Wake up') : t('ctx.sleep', 'Sleep (stops its processes)'),
        () => onToggleSleep(workspaceId),
      )}

      {/* Close */}
      {item(t('ctx.close'), () => onCloseWorkspace(workspaceId), true)}
      {item(t('ctx.closeOthers'), () => onCloseOthers(workspaceId), true)}

      <div className="ctx-menu__separator" />

      {/* Mark read/unread */}
      {item(t('ctx.markRead'), () => onMarkRead(workspaceId))}
      {item(t('ctx.markUnread'), () => onMarkUnread(workspaceId))}
    </div>
  );

  return ReactDOM.createPortal(menu, document.body);
}
