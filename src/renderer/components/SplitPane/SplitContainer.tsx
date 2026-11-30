import React, { useCallback } from 'react';
import { SplitNode, PaneId, WorkspaceId } from '../../../shared/types';
import PaneWrapper from './PaneWrapper';
import SplitDivider from './SplitDivider';
import { hasSizeLockedLeaf } from '../../store/split-utils';
import type { SurfaceDragCommitOptions, SurfaceDragPayload, SurfaceDragPreviewTarget } from './drag-preview-types';
import '../../styles/splitpane.css';

/** Get all pane IDs from a subtree — used as stable React key */
function getTreeKey(node: SplitNode): string {
  if (node.type === 'leaf') return node.paneId;
  return `${getTreeKey(node.children[0])}_${getTreeKey(node.children[1])}`;
}

function getFirstPaneId(n: SplitNode): PaneId {
  if (n.type === 'leaf') return n.paneId;
  return getFirstPaneId(n.children[0]);
}

interface SplitContainerProps {
  node: SplitNode;
  workspaceId: WorkspaceId;
  focusedPaneId: PaneId | null;
  onRatioChange?: (leftPaneId: PaneId, rightPaneId: PaneId, ratio: number) => void;
  onPaneFocus: (paneId: PaneId) => void;
  surfaceDrag: SurfaceDragPayload | null;
  onSurfaceDragStart: (payload: SurfaceDragPayload) => void;
  onSurfaceDragEnd: () => void;
  onSurfaceDragPreviewTarget: (targetPaneId: PaneId, target: SurfaceDragPreviewTarget) => void;
  onClearSurfaceDragPreview: () => void;
  onSurfaceDragCommit: (options?: SurfaceDragCommitOptions) => void;
  paneZooms?: Readonly<Record<string, number>>;
}

export default function SplitContainer({
  node,
  workspaceId,
  focusedPaneId,
  onRatioChange,
  onPaneFocus,
  surfaceDrag,
  onSurfaceDragStart,
  onSurfaceDragEnd,
  onSurfaceDragPreviewTarget,
  onClearSurfaceDragPreview,
  onSurfaceDragCommit,
  paneZooms = {},
}: SplitContainerProps) {
  if (node.type === 'leaf') {
    return (
      <div
        className="split-child"
        style={{ width: '100%', height: '100%' }}
        onClick={() => onPaneFocus(node.paneId)}
      >
        <PaneWrapper
          key={node.paneId}
          paneId={node.paneId}
          workspaceId={workspaceId}
          leaf={node}
          isFocused={focusedPaneId === node.paneId}
          surfaceDrag={surfaceDrag}
          onSurfaceDragStart={onSurfaceDragStart}
          onSurfaceDragEnd={onSurfaceDragEnd}
          onSurfaceDragPreviewTarget={onSurfaceDragPreviewTarget}
          onClearSurfaceDragPreview={onClearSurfaceDragPreview}
          onSurfaceDragCommit={onSurfaceDragCommit}
          onActivate={() => onPaneFocus(node.paneId)}
          onFocusPane={onPaneFocus}
          paneZoom={paneZooms[node.paneId] ?? 1}
        />
      </div>
    );
  }

  // Branch node
  const { direction, ratio, children } = node;
  const [leftChild, rightChild] = children;

  const leftPaneId = getFirstPaneId(leftChild);
  const rightPaneId = getFirstPaneId(rightChild);

  const handleDividerRatioChange = useCallback(
    (delta: number) => {
      if (!onRatioChange) return;
      const newRatio = Math.min(0.9, Math.max(0.1, ratio + delta));
      onRatioChange(leftPaneId, rightPaneId, newRatio);
    },
    [ratio, leftPaneId, rightPaneId, onRatioChange],
  );

  const handleDividerDoubleClick = useCallback(() => {
    onRatioChange?.(leftPaneId, rightPaneId, 0.5);
  }, [leftPaneId, rightPaneId, onRatioChange]);

  return (
    <div className={`split-container split-container--${direction}`}>
      <div className="split-child" style={{ flex: ratio }} key={getTreeKey(leftChild)}>
        <SplitContainer
          node={leftChild}
          workspaceId={workspaceId}
          focusedPaneId={focusedPaneId}
          onRatioChange={onRatioChange}
          onPaneFocus={onPaneFocus}
          surfaceDrag={surfaceDrag}
          onSurfaceDragStart={onSurfaceDragStart}
          onSurfaceDragEnd={onSurfaceDragEnd}
          onSurfaceDragPreviewTarget={onSurfaceDragPreviewTarget}
          onClearSurfaceDragPreview={onClearSurfaceDragPreview}
          onSurfaceDragCommit={onSurfaceDragCommit}
          paneZooms={paneZooms}
        />
      </div>

      <SplitDivider
        direction={direction}
        onRatioChange={handleDividerRatioChange}
        onDoubleClick={handleDividerDoubleClick}
        locked={hasSizeLockedLeaf(node)}
      />

      <div className="split-child" style={{ flex: 1 - ratio }} key={getTreeKey(rightChild)}>
        <SplitContainer
          node={rightChild}
          workspaceId={workspaceId}
          focusedPaneId={focusedPaneId}
          onRatioChange={onRatioChange}
          onPaneFocus={onPaneFocus}
          surfaceDrag={surfaceDrag}
          onSurfaceDragStart={onSurfaceDragStart}
          onSurfaceDragEnd={onSurfaceDragEnd}
          onSurfaceDragPreviewTarget={onSurfaceDragPreviewTarget}
          onClearSurfaceDragPreview={onClearSurfaceDragPreview}
          onSurfaceDragCommit={onSurfaceDragCommit}
          paneZooms={paneZooms}
        />
      </div>
    </div>
  );
}
