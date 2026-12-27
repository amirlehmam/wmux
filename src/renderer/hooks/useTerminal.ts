import { useEffect, useRef } from 'react';
import { dictationDelivery } from '../utils/dictation-delivery';
import { Terminal, ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { ImageAddon } from '@xterm/addon-image';
import { SerializeAddon } from '@xterm/addon-serialize';
import { ProgressAddon } from '@xterm/addon-progress';
import { useStore } from '../store';
import { useT } from '../i18n';
import type { Translator } from '../i18n/core';
import { collectActiveTerminalSurfaceIds, findSurfaceOwner } from '../store/split-utils';
import { fireNotification } from '../utils/notifications';
import { paneFontSize } from '../utils/wheel-zoom';
import { SplitNode, SurfaceId, ThemeConfig, type InsertionResult } from '../../shared/types';
import { UserColorScheme } from '../store/settings-slice';
import { normalizeOscTitle, isConsoleDefaultTitle } from '../store/osc-title-slice';
import { terminalBgAlpha } from '../store/backdrop';
import { createTerminalLinkActivation } from '../utils/terminal-links';
import { createFileLinkProvider } from '../utils/terminal-file-links';
import { openTerminalFileLink, terminalFileLinkExists } from '../utils/open-terminal-file-link';
import {
  MouseModeState,
  applyMouseModeSequences,
  emptyMouseModeState,
  isMouseTracking,
  takeMouseModeReplay,
} from '../utils/mouse-modes';
import { attachVisibleRenderer, rebuildVisibleRenderer, RendererHandle } from '../utils/terminal-renderer';
import { WidthChangeRebuild } from '../utils/renderer-rebuild';
import { terminalNeedsTransparency } from '../utils/terminal-theme';
import { resetTerminalModes } from '../utils/terminal-reset';
import { clearTerminalBuffer } from '../utils/terminal-clear';
import { trackScreenEvents } from '../utils/screen-report';
import {
  applyManualReset,
  beginSnapshotReplay,
  dispatchResetNotice,
  endSnapshotReplay,
  forgetAlternateScreen,
  trackAlternateScreenOwner,
} from '../utils/alt-screen-owner';
import { forgetSurfaceShellState, treeSurfaceIds, workspaceShellState } from '../utils/surface-shell-state';
import { forgetProgressTurn, noteSurfaceProgress } from '../utils/progress-turn';
import { windowsPtyCompat } from '../utils/windows-pty';
import { ReplayHold } from '../utils/replay-hold';
import { connectTerminalWithHistory, forgetPendingTerminalHistoryCreation, type RetainedTerminalEvents } from '../utils/terminal-history';
import { TerminalHistoryCheckpoints } from '../utils/terminal-history-checkpoints';
import { reportTerminalHistoryFailure } from '../utils/terminal-history-feedback';
import { RemountSnapshotCache, serializeRemountSnapshot, type RemountSnapshot } from '../utils/remount-snapshot';
import { anchorViewportLikeConpty, captureCursorLine, captureViewportTop, restoreCursorLine } from '../utils/conpty-anchor';
import { createTouchPanTracker } from '../utils/touch-pan';
import { createFlingVelocityTracker, startFling, stepFling, type Fling } from '../utils/touch-fling';
import { touchPanReports, wheelForward, type WheelSource } from '../utils/wheel-forward';
import { trimTrailingWhitespace } from '../utils/copy-text';
import { bellAction, normalizeBellStyle } from '../utils/terminal-bell';
import { playBellSound } from '../notification-sound';
import { normalizeRightClickMode, rightClickAction } from '../utils/terminal-right-click';
import { shouldCopyOnSelect } from '../utils/terminal-copy-on-select';
import { handleShiftEnter, isBareCtrlLetter, isShiftEnter } from './terminal-keys';
import { applyKeyRemap } from '../key-remaps';
import { claimsKeyEvent } from '../utils/shortcut-binding';
import { installXtermCompositionClauses } from '../utils/ime-composition';
import { isConEmuSubcommand, osc9CwdToOsc7 } from './osc9';
import { applyOsc7Cwd } from '../utils/osc7-cwd';
import { forgetSurface as forgetPromptLog, handlePromptMark, refreshHighlights } from '../utils/prompt-log';
import {
  handleScroll as handleAnchorScroll,
  isAutoHeld as isAnchorAutoHeld,
  isEngaged as isAnchorEngaged,
  noteOutput as notePromptOutput,
  release as releaseAnchor,
  releaseAll as releaseAllAnchors,
  setAttended as setAnchorAttended,
} from '../utils/prompt-anchor';
import { isFollowingOutput, shouldFollowOnReveal } from '../utils/reveal-follow';
import { withClaudeResume, resumeSpawnEnv } from './claude-resume-command';
import '@xterm/xterm/css/xterm.css';
import { trackTerminal, markTerminalDisposed } from '../utils/terminal-census';
import { setTerminalRenderPaused } from '../utils/terminal-render-pause';
import { writeAndAck, ackDropped, forgetPtyAck } from '../utils/pty-ack';

declare global {
  interface Window {
    wmux: any;
  }
}

interface UseTerminalOptions {
  surfaceId?: string;
  shell?: string;
  cwd?: string;
  /** Whether this terminal tab is currently visible (for refit on tab switch) */
  visible?: boolean;
  /** Whether this pane currently owns keyboard focus in the app.
   *  When both visible AND focused become true we pull DOM focus back onto
   *  xterm's hidden textarea — otherwise keystrokes go to whichever textarea
   *  was last focused (often in a now-hidden workspace), making the new
   *  session look "frozen". */
  focused?: boolean;
  /**
   * Changes when the terminal's element has been moved into another pane's
   * slot (#346, components/Terminal/terminal-keepalive.ts). A move inside one
   * commit leaves `visible`/`focused` unchanged, and removing the element from
   * the DOM blurred its textarea — so this re-runs the show path below.
   */
  attachGeneration?: number;
  /** The pane's zoom (#420): scales the font, so the terminal refits and reflows. */
  fontZoom?: number;
  /** Per-surface color scheme override — takes priority over terminalPrefs.theme. */
  colorScheme?: string;
  /** Quick-launch profile commands, run once after the PTY is first created (issue #32). */
  startupCommands?: string[];
  /** Extra shell environment (manifest panes, #284); `${env:NAME}` is resolved in main. */
  env?: Record<string, string>;
  /**
   * Claude Code session this surface was running when the session was saved
   * (issue #186). Only present on a restored tree, only honoured when
   * `workspacePrefs.restoreClaudeSessions` is on, and only on the FIRST PTY
   * this surface gets in this run — see `claude-resume-command.ts`.
   */
  claudeSessionId?: string;
  /** `CLAUDE_CONFIG_DIR` that session ran under, set on the PTY that resumes it. */
  claudeConfigDir?: string;
  /** Exact Codex conversation to resume, independently of Claude. */
  codexSessionId?: string;
  /** OpenCode session to resume on a restored pane (#290). */
  opencodeSessionId?: string;
  /** Antigravity CLI conversation to resume on a restored pane. */
  agySessionId?: string;
  /** Qwen Code session to resume on a restored pane. */
  qwenSessionId?: string;
  /** Omp session to resume on a restored pane. */
  ompSessionId?: string;
  /** pi session file to resume on a restored pane (#382). */
  piSessionFile?: string;
}

interface UseTerminalResult {
  terminalRef: React.RefObject<HTMLDivElement | null>;
  fit: () => void;
  xtermRef: React.RefObject<Terminal | null>;
  searchAddonRef: React.RefObject<SearchAddon | null>;
  /** The live PTY's id once attached; null before the first attach. */
  ptyIdRef: React.RefObject<string | null>;
}

function treeHasSurface(node: SplitNode, surfaceId: string): boolean {
  if (node.type === 'leaf') return node.surfaces.some((surface) => surface.id === surfaceId);
  return treeHasSurface(node.children[0], surfaceId) || treeHasSurface(node.children[1], surfaceId);
}

function findSurfaceLocation(node: SplitNode, surfaceId: string): { paneId: string } | null {
  if (node.type === 'leaf') {
    return node.surfaces.some((surface) => surface.id === surfaceId)
      ? { paneId: node.paneId }
      : null;
  }
  return findSurfaceLocation(node.children[0], surfaceId) || findSurfaceLocation(node.children[1], surfaceId);
}

// Auto-heal a stuck "Running" badge. A shell that emits "running" but is killed
// before returning to its prompt (e.g. an orchestration agent TUI reaped at
// teardown) never emits the matching "idle", stranding the sidebar on
// "Running". A PTY that has exited cannot be the running command, so THIS
// surface stops counting — and only this one: clearing the whole workspace here
// read "Idle" beside another pane's agent that was still at work (#294).
function clearStuckRunningState(surfaceId: string): void {
  try {
    forgetSurfaceShellState(surfaceId);
    const store = useStore.getState();
    const ws = store.workspaces.find((w) => treeHasSurface(w.splitTree, surfaceId));
    if (ws && ws.shellState === 'running') {
      store.updateWorkspaceMetadata(ws.id, { shellState: workspaceShellState(treeSurfaceIds(ws.splitTree), 'idle') });
    }
  } catch { /* best-effort: badge reset is non-critical */ }
}

// Snapshot the buffer before disposal so a terminal rebuilt on the same PTY
// can replay it (issue #49). Includes the alternate screen, so a TUI that is
// still running comes back on it. Skipped for a surface that has left the
// store — a close no longer pays for a snapshot nothing will read (see
// RemountSnapshotCache in utils/remount-snapshot.ts).
function snapshotSurfaceBuffer(
  surfaceId: string | undefined,
  serializeAddon: SerializeAddon,
  terminal: Terminal,
): void {
  if (!surfaceId) return;
  surfaceBufferCache.retire(surfaceId, () => {
    const text = serializeRemountSnapshot(serializeAddon);
    if (!text) return null;
    // The dimensions travel with the text because the replay only reproduces
    // the original screen at the original size: SerializeAddon restores the
    // cursor to its VIEWPORT row, and the PTY on the other side is still the
    // size we last told it. Replaying into a differently-sized buffer therefore
    // lands the cursor a different number of rows from the bottom than ConPTY
    // has it, and nothing afterwards corrects that. See restoreSurfaceState.
    return { text, cols: terminal.cols, rows: terminal.rows };
  });
}

/**
 * Record what the PTY actually spawned, for the tab caption.
 *
 * Writes `resolvedShell`, NOT `shell`. It used to write `shell`, which is also
 * the surface's respawn spec: `ssh user@host` was replaced by a bare
 * `…\ssh.exe`, persisted that way, and a restored ssh workspace then started
 * an ssh with no destination, printed usage and exited. The label only ever
 * needed a name to show, so it gets its own field and the spec stays intact.
 * Main also returns the original effective launch spec on reattachment, so
 * inheritance preserves arguments even if workspace/default preferences changed.
 */
function setResolvedShellForSurface(surfaceId: string | undefined, resolvedShell: string, launchShell: string): void {
  if (!surfaceId || !resolvedShell) return;
  const state = useStore.getState();
  const workspace = state.workspaces.find((ws) => treeHasSurface(ws.splitTree, surfaceId));
  if (!workspace) return;
  const location = findSurfaceLocation(workspace.splitTree, surfaceId);
  if (!location) return;
  state.updateSurface(workspace.id, location.paneId as any, surfaceId as any, { resolvedShell, launchShell });
}

/**
 * Type whatever main decided a paste or drop should produce.
 *
 * Main resolves the whole gesture — reads its own clipboard, uploads to the
 * pane's remote host when it is inside ssh, and quotes for the receiving
 * shell — so there is nothing to decide here. A null text means either
 * nothing to paste or a reported failure; inserting a local path in the
 * failure case would read as success while handing the remote shell a path
 * it cannot open.
 *
 * Module scope, not the terminal-setup closure, because BOTH paste bindings
 * need it: Ctrl+V is intercepted by xterm, while the configurable
 * `paste` shortcut (Ctrl+Shift+V by default) arrives as a `wmux:paste-terminal`
 * event on a different effect. They used to disagree — Ctrl+Shift+V read only
 * text, so a screenshot or a copied file did nothing at all.
 *
 * Routed through terminal.paste() so bracketed-paste mode is honored.
 */
function applyInsertion(
  term: Terminal,
  surfaceId: string | undefined,
  t: Translator,
  result: InsertionResult,
): void {
  if (result.failure) {
    window.wmux?.notification?.fire({
      surfaceId: surfaceId ?? '',
      // Composed here rather than in main so it can be translated: main hands
      // back the host and the transport's own complaint, and only the renderer
      // knows the user's language.
      text: t('terminal.uploadFailed', 'Upload to {host} failed: {reason}')
        .replace('{host}', result.failure.destination)
        .replace('{reason}', result.failure.detail),
      title: 'wmux',
    });
  }
  if (!result.text) return;
  term.paste(result.text);
  try { term.focus(); } catch { /* no-op */ }
}

/** Ctrl+click on a file path printed in the terminal; needs a surface to jail against. */
function registerFileLinks(
  terminal: Terminal,
  surfaceId: SurfaceId | undefined,
  handlers: Parameters<typeof createFileLinkProvider>[2],
): void {
  if (!surfaceId) return;
  terminal.registerLinkProvider(createFileLinkProvider(
    terminal,
    (path) => terminalFileLinkExists(surfaceId, path),
    handlers,
  ));
}

/** Buffer switches and resizes for `wmux read-screen --events`; none without a surface. */
function trackScreenEventsFor(surfaceId: string | undefined, terminal: Terminal) {
  return surfaceId ? trackScreenEvents(surfaceId, terminal) : undefined;
}

/** Read layout so a removed animation class takes effect before it is re-added. */
function forceReflow(host: HTMLElement): number {
  return host.offsetWidth;
}

/** The surface's own value, else the user's default, else '' (main decides). */
function withPreference(own: string | undefined, preferred: string | undefined): string {
  return own || preferred || '';
}

/**
 * The size to spawn a PTY at: the already-measured terminal, or nothing for a
 * hidden or not-yet-laid-out one (the PTY then starts at its default and is
 * resized when first shown).
 */
function proposeInitialDims(fitAddon: FitAddon): { cols?: number; rows?: number } {
  try {
    const dims = fitAddon.proposeDimensions();
    if (dims && dims.cols > 0 && dims.rows > 0) return { cols: dims.cols, rows: dims.rows };
  } catch { /* element not measurable yet — fall back to PTY default */ }
  return {};
}

/**
 * The visual bell (#335): a class on the xterm container whose ::after overlay
 * fades out. Removing and re-adding the class (with a forced reflow between)
 * restarts the animation, so a second bell mid-flash still reads as one.
 */
function flashBell(host: HTMLElement | null): void {
  if (!host) return;
  host.classList.remove('terminal-pane__container--bell');
  forceReflow(host);
  host.classList.add('terminal-pane__container--bell');
  // Matched by name: animationend bubbles, and xterm's own children animate.
  const done = (ev: AnimationEvent) => {
    if (ev.animationName !== 'terminal-bell-flash') return;
    host.removeEventListener('animationend', done);
    host.classList.remove('terminal-pane__container--bell');
  };
  host.addEventListener('animationend', done);
}

/**
 * Resolve the active color scheme name for a surface.
 * Priority: explicit `colorScheme` prop → user prefs default theme → 'Monokai'.
 */
function resolveSchemeName(override: string | undefined, prefsTheme: string | undefined): string {
  return override || prefsTheme || 'Monokai';
}

/**
 * A `#rgb` / `#rrggbb` colour as channels, or null for anything else.
 *
 * Theme backgrounds are hex, but a user colour scheme can hold any CSS colour,
 * so callers get null rather than a wrong number and decide what to do with it.
 */
export function parseHexColor(color: string): [number, number, number] | null {
  const hex = (color || '').trim();
  if (/^#[0-9a-fA-F]{3}$/.test(hex)) {
    return [
      parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16),
      parseInt(hex[3] + hex[3], 16),
    ];
  }
  if (/^#[0-9a-fA-F]{6}$/.test(hex)) {
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
  }
  return null;
}

/**
 * Apply an alpha channel to a CSS color for the custom-background feature
 * (issue #89). Theme backgrounds are hex (#rgb/#rrggbb); anything else is
 * returned unchanged rather than risk producing a string xterm can't parse.
 */
export function withBgAlpha(color: string, alpha: number): string {
  if (alpha >= 1 || !color) return color;
  const rgb = parseHexColor(color);
  if (!rgb) return color;
  const [r, g, b] = rgb;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

/**
 * Build an xterm ITheme from a bundled ThemeConfig plus an optional user
 * override (which partially replaces fields). This is what makes per-pane
 * `--color-scheme prod` work for user-defined schemes that aren't full themes.
 * `bgAlpha` < 1 makes the terminal background translucent so the custom
 * background layer behind the split tree shows through (issue #89).
 */
function buildXtermTheme(base: ThemeConfig, override?: UserColorScheme, bgAlpha = 1): ITheme {
  const fg = override?.foreground || base.foreground;
  const bg = withBgAlpha(override?.background || base.background, bgAlpha);
  const cursor = override?.cursor || base.cursor || fg;
  const palette = [...base.palette];
  if (override?.palette) {
    for (let i = 0; i < override.palette.length && i < 16; i++) {
      if (override.palette[i]) palette[i] = override.palette[i];
    }
  }
  return {
    background: bg,
    foreground: fg,
    cursor,
    cursorAccent: override?.cursorText || base.cursorText || bg,
    selectionBackground: override?.selectionBackground || base.selectionBackground,
    selectionForeground: override?.selectionForeground || base.selectionForeground,
    black: palette[0], red: palette[1], green: palette[2], yellow: palette[3],
    blue: palette[4], magenta: palette[5], cyan: palette[6], white: palette[7],
    brightBlack: palette[8], brightRed: palette[9], brightGreen: palette[10], brightYellow: palette[11],
    brightBlue: palette[12], brightMagenta: palette[13], brightCyan: palette[14], brightWhite: palette[15],
  };
}

const themeCache = new Map<string, ThemeConfig>();

// Tracks the DEC private mouse modes active for a given surface. Survives React
// remounts, for two reasons that used to be one:
//
//   1. the wheel handler needs to tell tmux (mouse-enabled) from a plain shell
//      even when xterm's buffer.active.type is reset after remount, and
//   2. the replacement xterm has to be put back into the mode the still-running
//      TUI believes it is in (issue #164). SerializeAddon carries the tracking
//      protocol across but NOT the coordinate encoding, so a remounted pane
//      tracked drags while reporting them in the legacy encoding — and the
//      application never re-sends its DECSET, because from its side nothing
//      happened.
//
// This was a single boolean until 1.0.0, which is what made (2) invisible: the
// encoding had nowhere to live.
const surfaceMouseModes = new Map<string, MouseModeState>();

/** The mode state for a surface, created on first use. */
function mouseModesFor(surfaceId: string): MouseModeState {
  let state = surfaceMouseModes.get(surfaceId);
  if (!state) {
    state = emptyMouseModeState();
    surfaceMouseModes.set(surfaceId, state);
  }
  return state;
}

// Serialized xterm buffers keyed by surfaceId, so a terminal that is
// disposed and rebuilt on the same PTY keeps its scrollback (issue #49). Since
// #346 a split-tree change no longer rebuilds one; what still does is listed
// on RemountSnapshotCache. Bounded, and only for surfaces still in the store.
const surfaceBufferCache = new RemountSnapshotCache({
  capacity: 32,
  isOpen: (surfaceId) => useStore.getState().workspaces.some((ws) => !ws.asleep && treeHasSurface(ws.splitTree, surfaceId)),
});

// Live xterm instances keyed by surfaceId, so the pipe bridge can read screen
// content (surface.read_text / `wmux read-screen`) from the active buffer.
// Module-level like surfaceMouseModes: survives remounts; entries are
// registered on mount and removed on unmount (guarded so a StrictMode
// setup→cleanup→setup sequence can't delete the replacement instance).
export const surfaceTerminalRegistry = new Map<string, Terminal>();

/** Notices for a terminal that has not mounted yet (#284) — drained on mount. */
const pendingPaneNotices = new Map<string, string[]>();

function writePaneNotice(term: Terminal, text: string): void {
  term.writeln(`\r\n\x1b[33m[wmux] ${text}\x1b[0m`);
}

/**
 * Show a `[wmux] …` line in a terminal — a workspace-manifest pane held back
 * by `after`/`waitFor`, or one whose wait gave up (#284). Written to xterm,
 * never to the PTY: it is wmux talking, not input. Parked until the pane
 * mounts when it arrives first, which it can: the workspace is a frame old.
 */
export function showPaneNotice(surfaceId: string, text: string): void {
  const term = surfaceTerminalRegistry.get(surfaceId);
  if (term) {
    writePaneNotice(term, text);
    return;
  }
  const queue = pendingPaneNotices.get(surfaceId) ?? [];
  if (queue.length < 20) queue.push(text);
  pendingPaneNotices.set(surfaceId, queue);
}

/**
 * surfaceId → the SerializeAddon already loaded into that surface's terminal
 * (#254). The remote console's snapshot handler (utils/remote-snapshot.ts)
 * serializes the live buffer when a phone attaches, and reuses this addon
 * rather than loading a second one per terminal, so an idle console costs
 * nothing. Kept in lockstep with surfaceTerminalRegistry: set beside it,
 * deleted under the same identity check.
 */
export const surfaceSerializerRegistry = new Map<string, SerializeAddon>();

export const terminalHistoryCheckpoints = new TerminalHistoryCheckpoints({
  terminals: () => surfaceTerminalRegistry,
  serializer: (surface) => surfaceSerializerRegistry.get(surface),
  bridge: () => window.wmux?.terminalHistory,
  lines: () => useStore.getState().terminalPrefs.scrollbackLines,
  report: reportTerminalHistoryFailure,
});

/**
 * surfaceId → count of PTY chunks written into that terminal.
 *
 * A change counter, not a byte count: screen detection only needs to know
 * whether the buffer could possibly differ since it last looked, and comparing
 * one integer is cheaper than re-reading and re-matching 40 lines. Never
 * pruned on purpose — a stale entry is one integer, and deleting it on teardown
 * would make a remounting tab look like it had new output.
 */
export const surfaceOutputSeq = new Map<string, number>();

/**
 * Width of the overview-ruler gutter, in CSS pixels, when prompt ticks are on.
 *
 * Also becomes the vertical scrollbar's width (xterm's Viewport derives one from
 * the other), so it is picked to look like a scrollbar rather than to be the
 * thinnest mark that renders.
 */
const PROMPT_RULER_WIDTH = 10;

/**
 * Resolve a surface's live terminal, for the modules that must NOT hold one.
 *
 * prompt-anchor.ts corrects a viewport a frame after the write that moved it,
 * by which time the pane may have been closed or remounted. Handing it this
 * lookup instead of a Terminal means it can never be the thing keeping a
 * disposed emulator alive — the same reason this registry exists at all.
 */
function resolveSurfaceTerminal(surfaceId: string): Terminal | undefined {
  return surfaceTerminalRegistry.get(surfaceId);
}

/**
 * surfaceId → the last OSC 0/2 title the pane set.
 *
 * xterm parses these and, until now, wmux threw every one away —
 * `terminal.onTitleChange` had zero occurrences in src/. Agent TUIs set it
 * ("✳ Claude Code", "codex — running"), so it is detection evidence that
 * survives a full-screen repaint scrolling the footer out of reach, and it is
 * the highest-priority region in the prior art's own Claude rules.
 *
 * Renderer-local, deliberately: it is only ever read by the detection loop two
 * files away, and a title is arbitrary process-controlled text that has no
 * reason to cross into main.
 */
export const surfaceTitle = new Map<string, string>();

/**
 * How long a burst of title changes is coalesced before one store write, in ms.
 *
 * Deduping alone is not enough. A program running a spinner in its own title
 * ("⠋ building", "⠙ building", …) emits DISTINCT titles at ~10 Hz, and the tab
 * bar subscribes to the store — so one write per change is a re-render of every
 * subscriber at PTY speed, which is the shape of issue #141. Trailing, so the
 * value that lands is always the newest one and never a stale frame of the
 * spinner.
 *
 * The detection map above is written on EVERY change, unthrottled: it is a plain
 * Map that nothing subscribes to, and the detection loop wants the latest fact.
 */
const OSC_TITLE_STORE_THROTTLE_MS = 200;

/** surfaceId → its pending trailing-throttle timer, so a burst arms only one. */
const titleFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Publish a surface's title into the store, at most once per throttle window.
 *
 * The store's own setter no-ops on an unchanged title, so a shell that re-emits
 * the same title on every prompt costs a timer and nothing else.
 */
function publishTitle(surfaceId: string): void {
  if (titleFlushTimers.has(surfaceId)) return;
  titleFlushTimers.set(surfaceId, setTimeout(() => {
    titleFlushTimers.delete(surfaceId);
    const title = surfaceTitle.get(surfaceId) ?? '';
    // A console's DEFAULT title (its exe path, #286) is no label: publish it as
    // "no title" so the tab keeps its cwd. Detection still sees the raw value.
    useStore.getState().setOscTitle(surfaceId, isConsoleDefaultTitle(title) ? '' : title);
  }, OSC_TITLE_STORE_THROTTLE_MS));
}

/**
 * Record OSC 0/2 for a surface. Returns the disposable, or null for a surface
 * with no id.
 *
 * Two consumers now, and the second one is issue #221. It used to be recorded
 * and never RENDERED, on the reasoning that wmux tab titles are the user's to
 * set and letting a program rewrite them would take that away. That reasoning
 * survives intact and is now expressed by the label chain instead: an explicit
 * `renameSurface` still wins outright, and the title only fills the gap where
 * the tab had no name of its own — where it beats naming every pane after the
 * one directory they are all sitting in.
 *
 * Normalised on the way IN rather than per consumer, so the detection loop and
 * the tab bar can never disagree about what the program said.
 */
function recordTitleChanges(terminal: Terminal, surfaceId: string | undefined) {
  if (!surfaceId) return null;
  return terminal.onTitleChange((title) => {
    const normalized = normalizeOscTitle(title);
    if (normalized) surfaceTitle.set(surfaceId, normalized);
    else surfaceTitle.delete(surfaceId);
    publishTitle(surfaceId);
  });
}

/** Forget a closed surface's pending title flush, so it cannot resurrect the entry. */
export function forgetSurfaceTitle(surfaceId: string): void {
  const timer = titleFlushTimers.get(surfaceId);
  if (timer) clearTimeout(timer);
  titleFlushTimers.delete(surfaceId);
  surfaceTitle.delete(surfaceId);
}

const terminalCloseCancellations = new Map<string, () => void>();

/**
 * Drop every module map entry a CLOSED terminal surface left behind (#385).
 *
 * Called from the destructive-close chokepoint (SURFACE_CLOSED_EVENT), never
 * from unmount: a terminal rebuilt on a live PTY needs all of these back. The
 * PTY-exit handler cleared the mouse modes and wheel remainder, but a close
 * unsubscribes that handler when the terminal unmounts, before the exit of the
 * PTY the close just killed comes back from main — so for a closed pane it
 * never ran, and every one of these kept an entry per surface ever opened.
 */
export function forgetClosedTerminal(surfaceId: string): void {
  terminalCloseCancellations.get(surfaceId)?.();
  terminalCloseCancellations.delete(surfaceId);
  terminalHistoryCheckpoints.close(surfaceId);
  forgetPendingTerminalHistoryCreation(surfaceId);
  forgetSurfaceTitle(surfaceId);
  surfaceMouseModes.delete(surfaceId);
  wheelLineAccum.delete(surfaceId);
  touchReportCarry.delete(surfaceId);
  surfaceOutputSeq.delete(surfaceId);
  pendingPaneNotices.delete(surfaceId);
  surfaceBufferCache.forget(surfaceId);
}

/**
 * The surface's workspace went to sleep (#504): drop what described the program
 * that stopped, so the shell started on waking does not inherit it. The title
 * and the saved output belong to the surface, which is still open.
 */
export function forgetSleepingTerminal(surfaceId: string): void {
  surfaceMouseModes.delete(surfaceId);
  wheelLineAccum.delete(surfaceId);
  touchReportCarry.delete(surfaceId);
  surfaceOutputSeq.delete(surfaceId);
  pendingPaneNotices.delete(surfaceId);
  surfaceBufferCache.forget(surfaceId);
  forgetPtyAck(surfaceId);
}

/** Which of the per-surface module maps above still hold `surfaceId`. Test seam. */
export function __terminalStateEntries(surfaceId: string): string[] {
  const held: Array<[string, { has(id: string): boolean }]> = [
    ['title', surfaceTitle],
    ['titleFlush', titleFlushTimers],
    ['mouseModes', surfaceMouseModes],
    ['wheel', wheelLineAccum],
    ['touch', touchReportCarry],
    ['outputSeq', surfaceOutputSeq],
    ['notices', pendingPaneNotices],
  ];
  return held.filter(([, map]) => map.has(surfaceId)).map(([name]) => name);
}

/** Test seam: seed the per-surface maps the way a live terminal would. */
export function __seedTerminalState(surfaceId: string): void {
  surfaceTitle.set(surfaceId, 'title');
  mouseModesFor(surfaceId);
  wheelLineAccum.set(surfaceId, 0.5);
  touchReportCarry.set(surfaceId, 0.25);
  surfaceOutputSeq.set(surfaceId, 1);
  showPaneNotice(surfaceId, 'held back');
  publishTitle(surfaceId);
}

/**
 * Wire a terminal up to the prompt log (issue #207): OSC 133 in, scroll out.
 *
 * Module-level, like `recordTitleChanges` above, for the same two reasons — the
 * mount effect is already at its complexity ceiling, and this is the piece a
 * reader looking for "where do prompt boundaries come from" needs to find
 * without reading 600 lines of terminal setup.
 *
 * Returns a disposable for the scroll listener, or null for a surface with no
 * id. The OSC handler needs no disposal: it belongs to the parser, which is
 * disposed with the terminal.
 */
function registerPromptMarks(terminal: Terminal, surfaceId: string | undefined) {
  if (!surfaceId) return null;

  // OSC 133 is the FinalTerm convention, as implemented by iTerm2, VS Code,
  // WezTerm and Windows Terminal. wmux's own shell integration emits it, and so
  // do bash-preexec, Starship and oh-my-posh — so a user who already had prompt
  // marks configured gets the prompt log with no wmux-specific setup at all.
  terminal.parser.registerOscHandler(133, (data) => {
    try {
      return handlePromptMark(terminal, surfaceId, data);
    } catch {
      // This runs inside the parser, on every byte the pane's program writes.
      // A malformed mark from whatever the user ran must cost that sequence,
      // never the pane.
      return false;
    }
  });

  // Declining an unrecognised subtype (iTerm2 and kitty both define vendor
  // extensions on this code) passes it on down xterm's handler chain — the same
  // rule the OSC 9 handler documents, for the same reason.
  const scroll = terminal.onScroll(() => handleAnchorScroll(terminal, surfaceId));

  // Rebuild the highlights after a resize (issue #230).
  //
  // Not because the marks die — they do not: xterm 6 reflows markers with their
  // content, so a band's row survives a narrow/widen intact. It is the
  // decoration that goes stale. Its `width` was `terminal.cols` at registration
  // time, so widening a pane leaves every band stopping short of the new right
  // edge; and a resize is precisely when a full-screen TUI repaints everything
  // it owns, which is when a band is most likely to have stopped sitting on its
  // prompt. Rebuilding re-runs the content check on every entry at once.
  //
  // Trailing-debounced because a window drag emits a resize per frame while up
  // to 200 decorations per surface would be torn down and rebuilt on each —
  // the shape issue #141 is a standing warning against. `onResize` already only
  // fires when the geometry actually changed.
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  const resize = terminal.onResize(() => {
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      try { refreshHighlights(terminal, surfaceId); } catch { /* a disposed terminal */ }
    }, 150);
  });

  return {
    dispose() {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      scroll.dispose();
      resize.dispose();
    },
  };
}

// Per-surface fractional-line accumulator for pixel-precision devices
// (touchpads, high-resolution mice). Those fire many events per second with
// tiny sub-line deltaY values, and the old `Math.max(1, round)` forced EVERY
// such micro-event to a whole line — so a gentle two-finger drag became a fast,
// jerky line-at-a-time jump. We now carry the sub-line remainder between events
// and only emit whole lines, which is what makes touchpad scrolling smooth.
const wheelLineAccum = new Map<string, number>();

// Round a line/page-mode delta away from zero so a notched wheel always moves at
// least one line per detent.
function snapWheelLines(amount: number): number {
  if (amount === 0) return 0;
  return Math.sign(amount) * Math.max(1, Math.round(Math.abs(amount)));
}

// Convert a wheel event to a line count (sign preserved).
//   line/page mode (notched wheels)   → at least one line per event
//   pixel mode (touchpads, precision) → accumulate against the REAL cell height
//                                        and emit only whole lines, keeping the
//                                        remainder for the next event
function wheelDeltaToLines(
  ev: WheelEvent,
  terminal: Terminal,
  host: HTMLElement | null,
  surfaceId: string | undefined,
): number {
  if (ev.deltaMode === 1 /* DOM_DELTA_LINE */) return snapWheelLines(ev.deltaY);
  if (ev.deltaMode === 2 /* DOM_DELTA_PAGE */) return snapWheelLines(ev.deltaY * (terminal.rows || 24));
  // DOM_DELTA_PIXEL. Use the measured cell height rather than a fixed 17px so the
  // mapping tracks the user's font size; fall back to 17 only when geometry is
  // unavailable (host not laid out yet).
  const rect = host?.getBoundingClientRect();
  const cellH = rect && terminal.rows > 0 ? rect.height / terminal.rows : 17;
  const key = surfaceId ?? '__no-surface__';
  const acc = (wheelLineAccum.get(key) ?? 0) + ev.deltaY / cellH;
  const lines = Math.trunc(acc);
  wheelLineAccum.set(key, acc - lines);
  return lines;
}

// Approximate the terminal cell (1-based col/row) under the mouse pointer so
// SGR wheel reports carry a sensible origin; falls back to the screen centre
// when geometry is unavailable.
function pointerCell(
  ev: WheelEvent,
  terminal: Terminal,
  host: HTMLElement | null,
): { col: number; row: number } {
  const rect = host?.getBoundingClientRect();
  if (!rect) return { col: Math.ceil(terminal.cols / 2), row: Math.ceil(terminal.rows / 2) };
  const cellW = terminal.cols > 0 ? rect.width / terminal.cols : 0;
  const cellH = terminal.rows > 0 ? rect.height / terminal.rows : 0;
  const col = cellW > 0
    ? Math.max(1, Math.min(terminal.cols, Math.ceil((ev.clientX - rect.left) / cellW)))
    : Math.ceil(terminal.cols / 2);
  const row = cellH > 0
    ? Math.max(1, Math.min(terminal.rows, Math.ceil((ev.clientY - rect.top) / cellH)))
    : Math.ceil(terminal.rows / 2);
  return { col, row };
}

// Marks a wheel event as SYNTHESIZED from a touch pan (issue #245). The
// touch-pan handler below dispatches real `WheelEvent`s so a finger inherits
// every behaviour the wheel has (#243) — but the two gestures do NOT agree on
// how many app-level reports a line is worth, and `wheelForward` needs to be
// told which one it is looking at.
//
// A private property rather than `ev.isTrusted`, which answers "who dispatched
// this" and not "what gesture is this": the next synthetic wheel from anywhere
// else would silently inherit touch semantics. A real-Chromium harness also
// shows both synthetic events read `isTrusted: false`, so a test cannot observe
// trust. The producer and the consumer are forty lines apart in this file, so
// this is a local protocol and not a module.
const TOUCH_WHEEL = Symbol('wmux:touch-wheel');
type TouchWheelSource = Exclude<WheelSource, 'wheel'>;
function markTouchWheel(ev: WheelEvent, source: TouchWheelSource): WheelEvent {
  (ev as unknown as Record<symbol, TouchWheelSource>)[TOUCH_WHEEL] = source;
  return ev;
}
function wheelSource(ev: WheelEvent): WheelSource {
  return (ev as unknown as Record<symbol, TouchWheelSource | undefined>)[TOUCH_WHEEL] ?? 'wheel';
}

// The fraction of a report a gained touch pan has not sent yet (#267), per
// surface. A module map like `wheelLineAccum`, and cleared when a finger lands
// so one gesture never starts with the previous one's remainder.
const touchReportCarry = new Map<string, number>();

// Forward a wheel scroll to the PTY for an app that owns the screen (alt buffer
// or mouse-tracking): SGR wheel reports (button 64=up/65=down) at the pointer
// cell when mouse tracking is on, else arrow keys (matching xterm's native
// _handlePassiveWheel fallback for non-mouse pagers like less/man).
//
// HOW MANY reports that is lives in `wheel-forward.ts` and is not obvious — one
// per EVENT for a mouse-tracking app, one per LINE for everything else. See
// that file; getting it wrong is #245.
function writeWheelToPty(
  ev: WheelEvent,
  terminal: Terminal,
  host: HTMLElement | null,
  ptyId: string,
  count: number,
  mouseTracking: boolean,
  surfaceId: string | undefined,
): void {
  const { col, row } = mouseTracking
    ? pointerCell(ev, terminal, host)
    : { col: 0, row: 0 }; // unused by the arrow branch
  const source = wheelSource(ev);
  let lines = count;
  // The pan gain (#267): only a finger PAN into a mouse-tracking app. Read at
  // event time so a Settings change applies to the next drag, not the next pane.
  if (mouseTracking && source === 'touch') {
    const key = surfaceId ?? '__no-surface__';
    const gained = touchPanReports(count, useStore.getState().terminalPrefs.touchPanGain, touchReportCarry.get(key) ?? 0);
    touchReportCarry.set(key, gained.carry);
    lines = gained.reports;
  }
  const write = wheelForward({ lines, mouseTracking, source, col, row });
  if (!write) return;
  for (let i = 0; i < write.repeats; i++) window.wmux.pty.write(ptyId, write.seq);
}

// Capture-phase wheel handler. We always take ownership (xterm's own forwarding
// is unreliable after the WebGL context swap, #41, and an adjacent <webview>
// compositor otherwise steals un-prevented wheel events, #47):
//   normal buffer + plain shell     → scroll wmux's own scrollback
//   alt buffer OR mouse-tracking app → forward to the PTY
// surfaceMouseModes (survives remounts) is the reliable mouse-active signal,
// since tmux doesn't re-send its DECSET enables on SIGWINCH after a remount.
function handleTerminalWheel(
  ev: WheelEvent,
  terminal: Terminal,
  host: HTMLElement | null,
  ptyId: string | null,
  surfaceId: string | undefined,
): void {
  if (ev.deltaY === 0) return;
  const isAltBuffer = terminal.buffer.active.type !== 'normal';
  const isMouseEnabled = !!surfaceId && isMouseTracking(surfaceMouseModes.get(surfaceId));

  if (!isAltBuffer && !isMouseEnabled) {
    ev.preventDefault();
    ev.stopPropagation();
    const lines = wheelDeltaToLines(ev, terminal, host, surfaceId);
    if (lines !== 0) terminal.scrollLines(lines);
    return;
  }

  ev.preventDefault();
  ev.stopPropagation();
  if (!ptyId) return;
  const count = wheelDeltaToLines(ev, terminal, host, surfaceId);
  if (count !== 0) writeWheelToPty(ev, terminal, host, ptyId, count, isMouseEnabled, surfaceId);
}

// Initial PTY resize after attach, retried via rAF until xterm's renderer has
// laid out and proposeDimensions() returns non-null (it can be null briefly
// after open()). Without a successful resize tmux never gets SIGWINCH and won't
// redraw into the new xterm instance. Module-level to avoid deep function nesting.
function scheduleInitialResize(
  ptyId: string,
  fit: () => void,
  fitAddon: FitAddon,
  ptyIdRef: { current: string | null },
  replayHold: ReplayHold,
  attempt = 0,
): void {
  // This is the resize that was measured taking the snapshot replay from 28
  // rows to 60 before it had been parsed: it runs from the PTY-attach
  // continuation, which is asynchronous and therefore races xterm's write
  // buffer. `fit()` refuses on its own while held; the PTY must be left alone
  // too, or the sides simply diverge from the other direction.
  if (replayHold.isHolding) return;
  fit();
  const dims = fitAddon.proposeDimensions();
  if (dims) {
    window.wmux.pty.resize(ptyId, dims.cols, dims.rows);
  } else if (attempt < 8) {
    requestAnimationFrame(() => {
      if (ptyIdRef.current === ptyId) scheduleInitialResize(ptyId, fit, fitAddon, ptyIdRef, replayHold, attempt + 1);
    });
  }
}

// Deferred visual safety-net: the initial resize already sent the correct PTY
// dimensions, but this ensures the renderer actually paints — refresh() marks
// rows dirty and scrollToBottom() flushes a pending paint regardless of renderer.
// No fit()/resize() here: a second resize at 300ms can return slightly different
// col/row counts (sub-pixel rounding) and clear the viewport just before paint.
// Returns the timer id so the caller can clear it on teardown.
function scheduleDeferredRepaint(terminal: Terminal): ReturnType<typeof setTimeout> {
  return setTimeout(() => {
    requestAnimationFrame(() => {
      try {
        terminal.scrollToBottom();
        terminal.refresh(0, terminal.rows - 1);
      } catch { /* best effort */ }
    });
  }, 300);
}

export async function fetchTheme(name: string): Promise<ThemeConfig> {
  const cached = themeCache.get(name);
  if (cached) return cached;
  try {
    const theme: ThemeConfig = await (window as any).wmux.config.getTheme(name);
    themeCache.set(name, theme);
    return theme;
  } catch {
    return themeCache.get('Monokai') || ({
      name: 'Monokai',
      background: '#272822', foreground: '#fdfff1', cursor: '#c0c1b5',
      cursorText: '', selectionBackground: '#57584f', selectionForeground: '#fdfff1',
      palette: ['#272822','#f92672','#a6e22e','#f4bf75','#66d9ef','#ae81ff','#a1efe4','#f8f8f2',
                '#75715e','#f92672','#a6e22e','#f4bf75','#66d9ef','#ae81ff','#a1efe4','#f9f8f5'],
      fontFamily: 'Cascadia Mono', fontSize: 13, backgroundOpacity: 1.0,
    } as ThemeConfig);
  }
}

export function useTerminal({ surfaceId, shell, cwd, visible = true, focused = true, attachGeneration, fontZoom = 1, colorScheme, startupCommands, env, claudeSessionId, claudeConfigDir, codexSessionId, opencodeSessionId, agySessionId, qwenSessionId, ompSessionId, piSessionFile }: UseTerminalOptions = {}): UseTerminalResult {
  const t = useT();
  const terminalRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  /**
   * Pins the terminal to a snapshot's size while that snapshot is being
   * replayed. A ref because `fit()` and every effect that resizes have to see
   * the SAME latch as the mount effect that set it; it is replaced per mount so
   * a hold can never survive the terminal it belonged to.
   */
  const replayHoldRef = useRef<ReplayHold>(new ReplayHold());
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const ptyIdRef = useRef<string | null>(null);
  const cleanupFnsRef = useRef<Array<() => void>>([]);
  /**
   * Stops a touch fling in flight (#248). A ref because three places outside
   * the touch handlers must be able to end one: a real wheel, the pane being
   * hidden (the `visible` effect), and unmount. Null when no terminal is mounted.
   */
  const cancelFlingRef = useRef<(() => void) | null>(null);
  const rendererRef = useRef<RendererHandle | null>(null);
  // Terminal setup is intentionally mount-once, but translations can change
  // while an upload is in flight. Completion always reads the current value.
  const translatorRef = useRef(t);
  translatorRef.current = t;
  // Captured in a ref so the (mount-once) terminal effect can read the latest
  // startup commands without listing them as a dependency.
  const startupCommandsRef = useRef<string[] | undefined>(startupCommands);
  startupCommandsRef.current = startupCommands;
  // Read at spawn only, like the commands: a later edit applies to the next PTY.
  const envRef = useRef<Record<string, string> | undefined>(env);
  envRef.current = env;
  const claudeSessionIdRef = useRef<string | undefined>(claudeSessionId);
  claudeSessionIdRef.current = claudeSessionId;
  const claudeConfigDirRef = useRef<string | undefined>(claudeConfigDir);
  claudeConfigDirRef.current = claudeConfigDir;
  const codexSessionIdRef = useRef<string | undefined>(codexSessionId);
  codexSessionIdRef.current = codexSessionId;
  const opencodeSessionIdRef = useRef<string | undefined>(opencodeSessionId);
  opencodeSessionIdRef.current = opencodeSessionId;
  const agySessionIdRef = useRef<string | undefined>(agySessionId);
  agySessionIdRef.current = agySessionId;
  const qwenSessionIdRef = useRef<string | undefined>(qwenSessionId);
  qwenSessionIdRef.current = qwenSessionId;
  const ompSessionIdRef = useRef<string | undefined>(ompSessionId);
  ompSessionIdRef.current = ompSessionId;
  const piSessionFileRef = useRef<string | undefined>(piSessionFile);
  piSessionFileRef.current = piSessionFile;
  // Read by the bell handler (#335), whose closure outlives every render.
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  // Whether the viewport was following output when this terminal was hidden;
  // null while it is shown. Read on show (utils/reveal-follow.ts).
  const followOnRevealRef = useRef<boolean | null>(null);
  // A settled column change replaces the WebGL renderer, as a hide/show does,
  // because that is the only thing that repaired #400's stale glyphs. Read
  // through refs: it fires after the resize that armed it, and only for a
  // terminal that is still shown and still on WebGL.
  const widthRebuildRef = useRef<WidthChangeRebuild | null>(null);
  widthRebuildRef.current ??= new WidthChangeRebuild(() => {
    const term = xtermRef.current;
    const handle = rendererRef.current;
    if (!term || !handle || !visibleRef.current) return;
    rendererRef.current = rebuildVisibleRenderer(term, handle);
  });

  // Subscribe to relevant settings so changes apply live.
  const prefs = useStore((s) => s.terminalPrefs);
  const schemeName = resolveSchemeName(colorScheme, prefs.theme);
  const userScheme = prefs.userColorSchemes?.[schemeName];
  // The terminal background goes translucent when there is something behind it
  // worth seeing: the in-app custom background layer (issue #89), or the actual
  // desktop through a transparent window. Either alone is enough, and with both
  // on the custom layer is what shows over the blurred desktop.
  //
  // Gated on there being a backdrop on purpose — alpha with nothing behind it
  // just reveals the opaque app chrome, which reads as a rendering bug.
  const appearance = useStore((s) => s.appearancePrefs);
  /** Prompt-log preferences (issue #207) — read here so highlights stay reactive. */
  const promptPrefs = useStore((s) => s.promptPrefs);
  // Not just the pref: while a restart is pending the window is still opaque,
  // so alpha here would reveal its flat backgroundColor instead of the desktop.
  const transparencyPending = useStore((s) => s.transparencyNeedsRestart);
  const bgAlpha = terminalBgAlpha(appearance, transparencyPending);

  const finishInsertion = (request: Promise<InsertionResult>): void => {
    // No `void` marker needed: the chain below ends in a .catch(), so the
    // promise is fully handled and nothing can go unobserved.
    request
      .then((result) => {
        // Do not close over the terminal that began the request. A tab can
        // remount while scp is running; use the current live instance, or drop
        // the late result after disposal.
        const currentTerminal = xtermRef.current;
        if (!currentTerminal || !ptyIdRef.current) return;
        applyInsertion(currentTerminal, surfaceId, translatorRef.current, result);
      })
      .catch(() => { /* nothing pasted rather than something wrong */ });
  };

  const fit = () => {
    // A snapshot replay pins the terminal to the size the snapshot was taken
    // at until it has actually been PARSED — `terminal.write()` is async, so
    // resizing before that lays the replay out at the wrong height and strands
    // the restored cursor. Gated here rather than at each caller because
    // fit() is reached from the ResizeObserver, the PTY attach, the visibility
    // effect and the theme effect, and one ungated path is enough to lose it.
    if (!replayHoldRef.current.request()) return;
    if (fitAddonRef.current) {
      try {
        // A change of COLUMNS reflows, and xterm and ConPTY anchor a reflow at
        // opposite ends of the viewport — the prompt strands a row per line
        // that wrapped or unwrapped (moving the window between monitors). Rows
        // alone already agree under windowsPty. See utils/conpty-anchor.ts.
        const term = xtermRef.current;
        const next = fitAddonRef.current.proposeDimensions();
        // Before attach there is no ConPTY viewport to match; history keeps
        // ordinary xterm reflow rather than orphaning its wrapped rows.
        const reflows = !!ptyIdRef.current && !!term && !!next && next.cols !== term.cols;
        const top = reflows ? captureViewportTop(term) : undefined;
        // After captureViewportTop: a tail it orphans is where ConPTY's copy of
        // the cursor's line starts (#273, see captureCursorLine).
        const cursorLine = reflows ? captureCursorLine(term) : undefined;
        const colsBefore = term?.cols;
        try {
          fitAddonRef.current.fit();
        } finally {
          // Even when fit() throws: these are what dispose the markers the
          // captures registered, and a leaked marker rides every later reflow
          // for the life of the terminal. The cursor goes back first, because
          // the anchor decides how far to scroll from the cursor's row.
          if (term) {
            restoreCursorLine(term, cursorLine);
            anchorViewportLikeConpty(term, top);
            if (colsBefore !== undefined) widthRebuildRef.current?.noteFit(colsBefore, term.cols);
          }
        }
      } catch {
        // ignore fit errors (e.g. terminal not yet visible)
      }
    }
  };

  useEffect(() => {
    if (!terminalRef.current) return;

    // Link clicks for both of xterm's link sources. A plain click on a link is
    // left to the app while it has mouse tracking on (#280) — see
    // utils/terminal-links. The getter runs on click, after `terminal` exists.
    const linkSurfaceId = surfaceId as SurfaceId | undefined;
    const links = createTerminalLinkActivation(
      () => terminal.modes.mouseTrackingMode,
      linkSurfaceId ? (path) => { void openTerminalFileLink(linkSurfaceId, path); } : undefined,
    );

    // Create terminal instance. Theme/font are applied from settings on creation
    // AND kept in sync via a later effect, so live edits repaint without recreation.
    const initialBackground = withBgAlpha('#272822', bgAlpha);
    const terminal = new Terminal({
      theme: {
        background: initialBackground,
        foreground: '#fdfff1',
        cursor: '#c0c1b5',
        selectionBackground: '#57584f',
        selectionForeground: '#fdfff1',
      },
      fontFamily: prefs.fontFamily || "'Cascadia Mono', 'Consolas', monospace",
      fontSize: paneFontSize(prefs.fontSize || 13, fontZoom),
      cursorBlink: prefs.cursorBlink ?? true,
      cursorStyle: prefs.cursorStyle || 'block',
      // A transparent glyph atlas loses subpixel text AA even when the window
      // is opaque. Follow the effective background; the resolved theme and
      // later appearance changes update this when applying the theme below.
      allowTransparency: terminalNeedsTransparency(initialBackground),
      allowProposedApi: true,
      // Read at click time, so referencing `terminal` here is safe (#280).
      linkHandler: links.linkHandler,
      scrollback: prefs.scrollbackLines || 10000,
      // Every wmux PTY is ConPTY, and xterm grows rows differently for one.
      // Without this a pane that gets TALLER (an adjacent pane closed, the
      // window resized) leaves xterm and ConPTY disagreeing about which row the
      // cursor is on, and the prompt strands itself in the middle of old output.
      // See utils/windows-pty.ts for the mechanism.
      windowsPty: windowsPtyCompat(window.wmux?.system?.osRelease ?? ''),
      // ConPTY reflows the cursor's line on a column change and sends nothing
      // after it; xterm's default leaves that line at the width it was drawn
      // at, so a prompt first drawn in a narrower pane stayed broken there
      // (#273). Cursor placement: fit() → captureCursorLine.
      reflowCursorLine: true,
    });

    xtermRef.current = terminal;
    trackTerminal(terminal);

    // Set true by the cleanup below. React StrictMode (dev) double-invokes
    // effects as setup → cleanup → setup, so the terminal can be disposed while
    // async work is still in flight (a late `pty.create().then()`, a buffered
    // `terminal.write()`, a queued requestAnimationFrame). Touching xterm after
    // dispose hits a render service whose renderer is gone and throws
    // "Cannot read properties of undefined (reading 'dimensions')" from deep in
    // Viewport.syncScrollArea. Every async callback checks this flag first.
    let disposed = false;
    let liveAttached = false;
    const preparation = new AbortController();
    const cancelClosed = () => { liveAttached = false; preparation.abort(); };
    if (surfaceId) terminalCloseCancellations.set(surfaceId, cancelClosed);
    const isCurrent = () => !disposed && !preparation.signal.aborted && xtermRef.current === terminal
      && (!surfaceId || (surfaceTerminalRegistry.get(surfaceId) === terminal
        && useStore.getState().workspaces.some((ws) => !ws.asleep && treeHasSurface(ws.splitTree, surfaceId))));

    // Create and load addons
    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon(links.activate, links.webLinkOptions);
    const searchAddon = new SearchAddon();
    const unicode11Addon = new Unicode11Addon();
    const imageAddon = new ImageAddon();
    const serializeAddon = new SerializeAddon();

    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;

    terminal.loadAddon(fitAddon);
    terminal.loadAddon(webLinksAddon);
    terminal.loadAddon(searchAddon);
    terminal.loadAddon(unicode11Addon);
    terminal.loadAddon(imageAddon);
    terminal.loadAddon(serializeAddon);
    registerFileLinks(terminal, linkSurfaceId, links.fileLinkHandlers);
    terminal.unicode.activeVersion = '11';

    // OSC 9;4 progress (ConEmu/Windows Terminal convention) → store, keyed by
    // surface. Surfaced on the tab, the sidebar workspace row, and the Windows
    // taskbar. State 0 (remove) deletes the entry rather than storing it.
    const progressAddon = new ProgressAddon();
    terminal.loadAddon(progressAddon);
    progressAddon.onChange(({ state, value }) => {
      if (disposed || !surfaceId) return;
      noteSurfaceProgress(surfaceId, state);
      const setSurfaceProgress = useStore.getState().setSurfaceProgress;
      if (state === 0) setSurfaceProgress(surfaceId, null);
      else setSurfaceProgress(surfaceId, { state: state as 1 | 2 | 3 | 4, value });
    });

    // Suppress xterm's automatic Primary Device Attributes (DA1) reply — the
    // main process answers DA1 instead (see DA1_QUERY in pty-manager.ts).
    //
    // xterm would otherwise answer a DA1 query (`\x1b[c` / `\x1b[0c`) by emitting
    // a reply through onData that we forward to the PTY. With the image addon
    // loaded that reply is `\x1b[?62;4;9;22c`. Because the PTY↔renderer hop is
    // multi-process, that reply arrives too late: it lands after the shell has
    // drawn its prompt, so oh-my-posh/PSReadLine echo it as a typed line (the
    // `[?62;4;9;22c` junk) and re-render. The main process now answers the same
    // probe in-process (instant), so we must stop xterm sending its slow
    // duplicate — otherwise the late reply leaks again.
    //
    // Registered AFTER the image addon so it wins precedence: xterm runs CSI
    // handlers newest-first and stops at the first returning true, so neither the
    // image addon's DA1 override nor xterm's built-in reply runs.
    terminal.parser.registerCsiHandler({ final: 'c' }, () => true);

    // Open terminal in the DOM
    terminal.open(terminalRef.current);

    // Size the buffer to the pane BEFORE anything is written into it. xterm
    // starts every terminal at 80x24, so a remount that replays a snapshot
    // (below) used to lay ~200 lines of scrollback into a 24-row buffer and only
    // reach the rAF fit() further down afterwards — a single ~20-row growth on
    // an already-full buffer, which is the largest possible dose of the ConPTY
    // row-growth mismatch windowsPty above exists to prevent. Safe to run
    // synchronously here: proposeDimensions only needs the element laid out,
    // which it is once open() has attached to it. The rAF fit() stays as the
    // safety net for a pane that is not measurable yet (a hidden tab).
    fit();

    const replayHold = new ReplayHold();
    replayHoldRef.current = replayHold;

    if (surfaceId) {
      surfaceTerminalRegistry.set(surfaceId, terminal);
      surfaceSerializerRegistry.set(surfaceId, serializeAddon);
    }
    const releaseDictation = surfaceId ? dictationDelivery.register(surfaceId, crypto.randomUUID(),
      (text) => terminal.paste(text),
      () => isCurrent() && liveAttached && !replayHold.isHolding && !!ptyIdRef.current,
    ) : () => {};

    const stopHistoryObservation = terminalHistoryCheckpoints.observe(terminal, () => isCurrent() && liveAttached);

    const titleDisposable = recordTitleChanges(terminal, surfaceId);
    const screenEventsDisposable = trackScreenEventsFor(surfaceId, terminal);

    // Restore a buffer snapshot captured before a previous unmount (issue #49).
    // Run by the PTY lookup below, just before it attaches, so the restored
    // scrollback lands ahead of any PTY output — and only once the lookup has
    // said whether the PTY is the one the snapshot was taken from. A fresh PTY
    // gets nothing: replaying a dead TUI's alternate screen into a new shell
    // put its prompt on the alternate buffer (see utils/remount-snapshot.ts).
    // A TUI that was on the alternate screen comes back on it, and redraws
    // there via the post-remount SIGWINCH.
    const restoreSurfaceState = (ptyReused: boolean, completed?: RemountSnapshot) => {
      // StrictMode's discarded first mount answers its lookup too, and must not
      // take the snapshot its replacement is waiting for.
      if (!isCurrent() || !surfaceId) return;
      // A create response can outlive its renderer mount. Only the confirmed
      // fresh handoff reaches here; unconfirmed disk state never enters the cache.
      if (completed) surfaceBufferCache.retire(surfaceId, () => completed);
      const snapshot = surfaceBufferCache.take(surfaceId, ptyReused);
      if (snapshot) {
        // Replay at the size the snapshot was taken at, undoing the fit()
        // above — and HELD there, not merely set there. SerializeAddon restores
        // the cursor to its VIEWPORT row, so the replayed screen agrees with
        // ConPTY's about where the cursor is only at the size ConPTY still has;
        // and `terminal.write()` is asynchronous, so a bare resize pins only the
        // size the bytes are QUEUED at. The pane need not be the size the
        // snapshot was taken at, so the PTY attach, the ResizeObserver and the
        // visibility effect are all racing the parse to re-fit it. The
        // hold is what keeps them out of it; see utils/replay-hold.ts for the
        // measurement. Growing to the pane's real size then happens once, in the
        // write callback, applied to BOTH sides in step — which with windowsPty
        // set moves the cursor the same way on each.
        replayHold.hold();
        terminal.resize(snapshot.cols, snapshot.rows);
        // The replayed ?1049h is the old screen coming back, not a program
        // entering it; Reset terminal state already knows who is on it (#357).
        beginSnapshotReplay(surfaceId);
        terminal.write(snapshot.text, () => {
          // Parsed at last. Release, and grow to the pane's real size — applied
          // to xterm and the PTY together, which is the single in-step growth
          // `windowsPty` makes correct on both sides. Not only when a sync was
          // refused while held: the hold starts after the async PTY lookup, by
          // which time the pane has usually been fitted already, and the resize
          // above undid that.
          replayHold.release();
          if (!isCurrent()) return;
          endSnapshotReplay(surfaceId);
          fit();
          const dims = fitAddonRef.current?.proposeDimensions();
          if (dims && ptyIdRef.current && (dims.cols !== snapshot.cols || dims.rows !== snapshot.rows)) {
            window.wmux.pty.resize(ptyIdRef.current, dims.cols, dims.rows);
          }
        });
      }

      // Put the replacement terminal back into the mouse modes the STILL-RUNNING
      // application believes are active (issue #164).
      //
      // This has to happen even though the snapshot above already carries some
      // of it, because SerializeAddon emits the tracking protocol (?1000/?1002/
      // ?1003) and not the coordinate encoding (?1006/?1016). A remounted pane
      // therefore came up tracking drags but reporting them in the legacy
      // encoding, while the TUI was still decoding SGR — and nothing corrected
      // it, since from the application's side nothing happened and there is no
      // reason for it to re-send its DECSET.
      //
      // Written AFTER the snapshot so it wins: the snapshot's own protocol
      // sequence is idempotent with this one, and replaying every active mode
      // means the new terminal's flags match the original rather than merely
      // behaving the same, so a later DECRST from the application lands on the
      // state it expects.
      //
      // Unconditional on having a snapshot, deliberately: the modes are the
      // application's state, not the buffer's, and a mount that reattaches to a
      // live PTY needs them whether or not a buffer came with it. A fresh PTY
      // gets none, for the same reason the snapshot is withheld: the
      // application that asked for them is gone. Its wheel remainder goes too,
      // as on the exit path.
      const replay = takeMouseModeReplay(surfaceMouseModes, surfaceId, ptyReused);
      if (replay) terminal.write(replay);
      if (!ptyReused) wheelLineAccum.delete(surfaceId);
    };

    // Wheel handling — we always take ownership on the capture phase (xterm's
    // own forwarding is unreliable after the WebGL context swap, #41, and an
    // adjacent <webview> compositor otherwise steals un-prevented wheel events,
    // #47). Two outcomes, decided per surface:
    //   normal buffer + plain shell      → scroll wmux's own scrollback
    //   alt buffer OR mouse-tracking app  → forward to the PTY (SGR wheel reports
    //                                        if mouse tracking is on, else arrows)
    //
    // Buffer type alone is not enough: an app can track the mouse on the normal
    // buffer. surfaceMouseModes (module-level, survives remounts) answers that;
    // the buffer type itself survives a remount (utils/remount-snapshot.ts).
    const wheelHost = terminalRef.current;
    const onWheelCapture = (ev: WheelEvent) => {
      // A REAL wheel (or touchpad) takes the pane over from a touch fling
      // (#248) — two sources scrolling at once is a fight, and the hand on the
      // device is the one that means it. The fling's own synthetic events come
      // through here too, so the source check is what keeps a fling from
      // cancelling itself on its first frame.
      if (wheelSource(ev) === 'wheel') cancelFlingRef.current?.();
      handleTerminalWheel(ev, terminal, terminalRef.current, ptyIdRef.current, surfaceId);
    };
    wheelHost.addEventListener('wheel', onWheelCapture, { capture: true, passive: false });
    cleanupFnsRef.current.push(() => {
      wheelHost.removeEventListener('wheel', onWheelCapture, { capture: true } as any);
    });

    // Touch pan → wheel (issue #243). A finger dragged over a pane scrolled
    // nothing: xterm 6.0.0 replaced its native overflow scroller with a
    // wheel-only overlay and shipped no touch replacement, and wmux added no
    // fallback of its own.
    //
    // This SYNTHESIZES a wheel event rather than calling scrollLines, and that
    // is the whole design. `handleTerminalWheel` just above already decides
    // between scrollback, SGR wheel reports and arrow keys for a pager on the
    // alt screen; routing the gesture through it means a finger behaves
    // identically to the wheel in every pane, including the alt-screen agent
    // TUIs (opencode, Claude Code, Codex) that upstream's own fix would still
    // leave inert — the alternate buffer has no scrollback for it to move.
    //
    // POINTER events, not Touch events: Electron delivers pointer events
    // reliably while the Touch Events API is not guaranteed to be enabled.
    // `pointerType === 'touch'` is the gate, so a mouse or a pen never reaches
    // any of this and the wheel path is untouched on a machine with no
    // touchscreen.
    //
    // `clientX/clientY` are carried onto the synthetic event because
    // `handleTerminalWheel` reads them: with mouse tracking on it reports the
    // wheel at the pointer's CELL, and an event without coordinates would
    // report every flick at the top-left corner.
    //
    // preventDefault is called only while actually panning — `{ passive: false }`
    // is what makes that legal. A horizontal drag is deliberately left alone so
    // that whatever the platform does with it (a selection, today nothing) is
    // not taken away by this.
    const touchHost = terminalRef.current;
    const panTracker = createTouchPanTracker();
    // markTouchWheel: a finger and a detent disagree about how many app-level
    // reports one line is worth, and only the dispatcher knows which this is
    // (#245). Everything else about the event is deliberately identical. The
    // fling below goes through this SAME function, so momentum is a pan that
    // continues rather than a second scrolling mechanism.
    const dispatchTouchWheel = (deltaY: number, clientX: number, clientY: number, source: 'touch' | 'fling' = 'touch') => {
      touchHost.dispatchEvent(markTouchWheel(new WheelEvent('wheel', {
        deltaY,
        deltaMode: 0, // DOM_DELTA_PIXEL — wheelDeltaToLines owns the cell maths
        clientX,
        clientY,
        bubbles: true,
        cancelable: true,
      }), source));
    };

    // Momentum after a flick (issue #248). The physics — release velocity,
    // thresholds, cap, decay — is pure in `touch-fling.ts`; this is only the
    // rAF loop that feeds it frame times and dispatches what it returns.
    //
    // The loop must never outlive its reason to run: it is cancelled by a new
    // pointerdown of ANY type (a mouse click or a pen means "stop" as surely as
    // a finger does — and a second finger landing is how a rejected gesture
    // begins), by a real wheel event (see onWheelCapture), by the pane being
    // hidden (the `visible` effect), and by unmount. `flingRaf` is the single
    // handle, so cancelling is always one `cancelAnimationFrame`.
    const flingVelocity = createFlingVelocityTracker();
    let fling: Fling | null = null;
    let flingRaf = 0;
    let flingLastT = 0;
    let flingX = 0;
    let flingY = 0;
    const cancelFling = () => {
      if (flingRaf) cancelAnimationFrame(flingRaf);
      flingRaf = 0;
      fling = null;
    };
    const flingFrame = (now: number) => {
      flingRaf = 0;
      if (!fling) return;
      // `now` (rAF) and the pointerup's `timeStamp` share Chromium's
      // performance.now() timeline, so the first frame integrates the real
      // time since the lift rather than skipping or double-counting it.
      const step = stepFling(fling, Math.max(0, now - flingLastT));
      flingLastT = now;
      fling = step.next;
      // Fractional pixels are fine: wheelDeltaToLines accumulates them per
      // surface, exactly as it does for a slow pan.
      // Tagged 'fling', not 'touch': the pan gain must not shorten the glide (#267).
      if (step.deltaY !== 0) dispatchTouchWheel(step.deltaY, flingX, flingY, 'fling');
      if (fling) flingRaf = requestAnimationFrame(flingFrame);
    };
    cancelFlingRef.current = cancelFling;

    const onTouchPanDown = (ev: PointerEvent) => {
      cancelFling();
      if (ev.pointerType !== 'touch') return;
      // Only a FIRST finger starts a new velocity history; a second one is a
      // pinch and the tracker is about to reject it anyway.
      if (panTracker.phase === 'idle') {
        flingVelocity.reset();
        touchReportCarry.delete(surfaceId ?? '__no-surface__');
      }
      panTracker.down(ev.pointerId, ev.clientX, ev.clientY);
    };
    const onTouchPanMove = (ev: PointerEvent) => {
      if (ev.pointerType !== 'touch') return;
      const deltaY = panTracker.move(ev.pointerId, ev.clientX, ev.clientY);
      if (!panTracker.panning) return;
      ev.preventDefault();
      // Sampled only once the pan is COMMITTED (past the slop, vertical), so a
      // tap or a sideways drag never has a velocity to fling with.
      flingVelocity.add(ev.timeStamp, ev.clientY);
      if (deltaY === 0) return;
      dispatchTouchWheel(deltaY, ev.clientX, ev.clientY);
    };
    const onTouchPanEnd = (ev: PointerEvent) => {
      if (ev.pointerType !== 'touch') return;
      const wasPanning = panTracker.panning;
      panTracker.up(ev.pointerId);
      // A fling only follows the panning finger lifting off an otherwise empty
      // screen: the tracker goes panning → idle for exactly that. Any other
      // path — a second finger (rejected), the pan finger lifting mid-pinch
      // (rejected), a pointercancel (the platform took the gesture) — ends
      // without momentum.
      if (ev.type !== 'pointerup' || !wasPanning || panTracker.phase !== 'idle') return;
      fling = startFling(flingVelocity.releaseVelocity(ev.timeStamp));
      flingVelocity.reset();
      if (!fling) return;
      flingLastT = ev.timeStamp;
      flingX = ev.clientX;
      flingY = ev.clientY;
      flingRaf = requestAnimationFrame(flingFrame);
    };
    touchHost.addEventListener('pointerdown', onTouchPanDown, { passive: true });
    touchHost.addEventListener('pointermove', onTouchPanMove, { passive: false });
    touchHost.addEventListener('pointerup', onTouchPanEnd, { passive: true });
    // pointercancel fires when the platform takes the gesture over (a system
    // edge swipe, the pointer leaving the window). Without it the tracker keeps
    // a finger down forever and the NEXT one is read as a second contact and
    // rejected — the feature would work exactly once.
    touchHost.addEventListener('pointercancel', onTouchPanEnd, { passive: true });
    cleanupFnsRef.current.push(() => {
      touchHost.removeEventListener('pointerdown', onTouchPanDown);
      touchHost.removeEventListener('pointermove', onTouchPanMove);
      touchHost.removeEventListener('pointerup', onTouchPanEnd);
      touchHost.removeEventListener('pointercancel', onTouchPanEnd);
      panTracker.reset();
      cancelFling();
      if (cancelFlingRef.current === cancelFling) cancelFlingRef.current = null;
    });

    // A Ctrl+click wmux opens must not also be reported to the app (#353) —
    // see claimsLinkMouseDown. Capture phase on the container, so the press
    // stops before xterm's reporter and its Linkifier, both on descendants.
    // The release is taken on `window` like xterm's own (it binds `document`
    // mouseup once a press is reported), since the button can come up outside
    // the pane. The pane's click-to-focus listens for `click`, which stopping
    // these does not cancel; the focus xterm's mousedown would have given the
    // terminal is given here instead.
    const onLinkMouseDown = (ev: MouseEvent) => {
      if (!links.claimMouseDown(ev)) return;
      ev.preventDefault();
      ev.stopPropagation();
      terminal.focus();
    };
    const onLinkMouseUp = (ev: MouseEvent) => {
      if (!links.claimMouseUp(ev)) return;
      ev.preventDefault();
      ev.stopPropagation();
    };
    touchHost.addEventListener('mousedown', onLinkMouseDown, true);
    window.addEventListener('mouseup', onLinkMouseUp, true);
    cleanupFnsRef.current.push(() => {
      touchHost.removeEventListener('mousedown', onLinkMouseDown, true);
      window.removeEventListener('mouseup', onLinkMouseUp, true);
    });


    // File drag-and-drop → insert the dropped path(s) into the terminal.
    // Windows Terminal and macOS Terminal both do this (issue #33). The browser's
    // DEFAULT drop action is to navigate the window to file:///… which would unload
    // the whole app, so we preventDefault on BOTH dragover (to mark a valid drop
    // target) and drop. Electron 33 removed File.path, so genuine DOM File
    // objects go to preload, where webUtils resolves them without exposing an
    // arbitrary path-string upload API. Results use terminal.paste() so
    // bracketed-paste mode is honored,
    // matching the Ctrl+V / image-paste handlers below.
    const dropHost = terminalRef.current;
    const onDragOver = (ev: DragEvent) => {
      if (ev.dataTransfer?.types?.includes('Files')) {
        ev.preventDefault();
        ev.dataTransfer.dropEffect = 'copy';
      }
    };
    const onDrop = (ev: DragEvent) => {
      const files = ev.dataTransfer?.files;
      if (!files || files.length === 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      // Shift inverts: insert the local path even when the pane is remote.
      // Drop only — Ctrl+Shift+V is already the paste binding, so Shift is
      // not free as a paste modifier (cmux scopes it to drop for the same
      // reason).
      finishInsertion(
        window.wmux.remote.resolveDrop(surfaceId ?? '', Array.from(files), ev.shiftKey),
      );
    };
    // Right-click: copy the selection or paste (#336) — see
    // utils/terminal-right-click.ts. `contextmenu` rather than mousedown or
    // auxclick: it fires once per gesture, after xterm has already handled the
    // button (a mouse report, for a tracking app), and Chromium never pastes on
    // it, so there is no second insert to cancel the way Ctrl+V has to. On the
    // xterm container only, so the overlays above it keep their own clicks.
    // Shift is free as a modifier here, unlike on drop: no binding uses it.
    const onContextMenu = (ev: MouseEvent) => {
      const action = rightClickAction({
        mode: normalizeRightClickMode(useStore.getState().terminalPrefs.rightClick),
        hasSelection: terminal.hasSelection(),
        mouseTracking: !!surfaceId && isMouseTracking(surfaceMouseModes.get(surfaceId)),
        shiftKey: ev.shiftKey,
      });
      if (action === 'passthrough') return;
      ev.preventDefault();
      ev.stopPropagation();
      if (action === 'copy') {
        // Trimmed like Ctrl+C: ConPTY pads lines with real spaces (#102).
        const selection = trimTrailingWhitespace(terminal.getSelection());
        if (selection) navigator.clipboard.writeText(selection).catch(() => { /* nothing copied */ });
        terminal.clearSelection();
        try { terminal.focus(); } catch { /* no-op */ }
        return;
      }
      // The SAME resolver as Ctrl+V, so a right-click means exactly what it
      // does: bracketed paste, image/file paste, scp for an ssh pane (#195).
      finishInsertion(window.wmux.remote.resolvePaste(surfaceId ?? ''));
    };
    // Copy on select (#487) — see utils/terminal-copy-on-select.ts. The release
    // is listened for on the window, not the container: a drag that ends
    // outside the pane still made a selection. Read one task later, so xterm's
    // own mouseup has settled the selection first.
    let pendingSelectRelease: ((ev: MouseEvent) => void) | null = null;
    const onSelectPress = (down: MouseEvent) => {
      if (down.button !== 0 || !useStore.getState().terminalPrefs.copyOnSelect) return;
      if (pendingSelectRelease) window.removeEventListener('mouseup', pendingSelectRelease, true);
      const onRelease = (up: MouseEvent) => {
        window.removeEventListener('mouseup', onRelease, true);
        pendingSelectRelease = null;
        setTimeout(() => {
          if (!shouldCopyOnSelect({
            enabled: useStore.getState().terminalPrefs.copyOnSelect,
            button: up.button,
            hasSelection: terminal.hasSelection(),
            mouseTracking: !!surfaceId && isMouseTracking(surfaceMouseModes.get(surfaceId)),
            shiftKey: down.shiftKey || up.shiftKey,
          })) return;
          // Trimmed like Ctrl+C: ConPTY pads lines with real spaces (#102).
          // Through main's clipboard, which needs no focused document.
          const selection = trimTrailingWhitespace(terminal.getSelection());
          if (selection) window.wmux?.clipboard?.writeText?.(selection);
        }, 0);
      };
      pendingSelectRelease = onRelease;
      window.addEventListener('mouseup', onRelease, true);
    };
    dropHost.addEventListener('dragover', onDragOver);
    dropHost.addEventListener('drop', onDrop);
    dropHost.addEventListener('contextmenu', onContextMenu);
    dropHost.addEventListener('mousedown', onSelectPress);
    cleanupFnsRef.current.push(() => {
      dropHost.removeEventListener('dragover', onDragOver);
      dropHost.removeEventListener('drop', onDrop);
      dropHost.removeEventListener('contextmenu', onContextMenu);
      dropHost.removeEventListener('mousedown', onSelectPress);
      if (pendingSelectRelease) window.removeEventListener('mouseup', pendingSelectRelease, true);
    });

    // Korean/CJK IME reliability fix.
    // xterm.js's CompositionHelper._finalizeComposition (unchanged through 6.0)
    // defers reading the textarea via setTimeout(0), which races against fast Hangul composition
    // (an ending jamo can migrate into the next syllable before the timer fires,
    // producing dropped/duplicated/wrong characters). Modern Chromium updates
    // the textarea synchronously before compositionend, so we replace
    // _finalizeComposition with a sync implementation that reads the textarea
    // at event-time and clears the consumed portion to prevent double-consume
    // by the subsequent input event.
    const xtermCore: any = (terminal as any)._core;
    const compositionHelper: any = xtermCore?._compositionHelper;
    if (compositionHelper && xtermCore?.textarea) {
      compositionHelper._finalizeComposition = function (this: any, _waitForPropagation: boolean): void {
        if (this._compositionView) {
          this._compositionView.classList.remove('active');
          this._compositionView.textContent = '';
        }
        this._isComposing = false;
        this._isSendingComposition = false;
        const start: number = this._compositionPosition?.start ?? 0;
        const ta: HTMLTextAreaElement = this._textarea;
        const value = ta.value;
        const input = value.substring(start);
        if (input.length > 0 && this._coreService) {
          this._coreService.triggerDataEvent(input, true);
        }
        ta.value = value.substring(0, start);
        this._compositionPosition = { start: 0, end: 0 };
        this._dataAlreadySent = '';
      };

      // Show where the IME is inside the composition — its caret or selected
      // clause — instead of xterm's flat black block (#301).
      cleanupFnsRef.current.push(installXtermCompositionClauses(terminal, compositionHelper, xtermCore.textarea));
    }

    const notify = (text: string, title?: string) => {
      const id = ptyIdRef.current || '';
      const state = useStore.getState();
      const owner = findSurfaceOwner(state.workspaces, id as SurfaceId);
      fireNotification(id, owner?.workspaceId ?? null, text, state.addNotification, title);
    };

    // Register OSC notification handlers
    // OSC 9: basic notification (iTerm2 style)
    terminal.parser.registerOscHandler(9, (data) => {
      // ConEmu/Windows Terminal overload OSC 9 with numeric subcommands —
      // "9;<cwd>" (our own cmd integration and the standard WT PowerShell
      // prompt snippet emit this on EVERY prompt redraw) and "4;<state>;<n>"
      // (progress). Only bare text is an iTerm2 notification (#127).
      //
      // Reuse OSC 7's main-process validation and explorer/store updates. The
      // path is literal, not URL-encoded; the adapter preserves '%' in names.
      const cwdReport = osc9CwdToOsc7(data);
      if (cwdReport !== null) {
        const surfaceId = ptyIdRef.current as SurfaceId | null;
        if (surfaceId) void applyOsc7Cwd(surfaceId, cwdReport);
        return true;
      }

      // For other numeric subcommands return FALSE: xterm runs newest-first and stops
      // at the first one returning true. ProgressAddon also registers on OSC 9
      // but is loaded earlier (above), so this handler always sees the sequence
      // first — swallowing it with `true` starved the addon and the OSC 9;4
      // progress bar never fired at all (dead since it shipped in 0.23.0).
      // Declining passes the sequence down the chain to the addon.
      if (isConEmuSubcommand(data)) return false;
      notify(data);
      return true;
    });

    // OSC 99: rich notification (kitty style)
    terminal.parser.registerOscHandler(99, (data) => {
      // Parse kitty notification format: key=value pairs separated by ;
      const params: Record<string, string> = {};
      data.split(';').forEach(part => {
        const [k, ...v] = part.split('=');
        if (k && v.length) params[k.trim()] = v.join('=').trim();
      });
      notify(params.body || params.d || data, params.title || params.t);
      return true;
    });

    // OSC 777: rxvt-unicode style (notify;title;body)
    terminal.parser.registerOscHandler(777, (data) => {
      const parts = data.split(';');
      if (parts[0] === 'notify' && parts.length >= 3) {
        notify(parts.slice(2).join(';'), parts[1]);
      }
      return true;
    });

    // OSC 7: the shell's working directory, reported through its own output
    // (#378) — how a WSL shell, which has no pipe and no WMUX_SURFACE_ID when
    // `wsl` is typed into a PowerShell pane, moves the explorer. Forwarded raw;
    // main decides whether the path is one wmux may act on.
    terminal.parser.registerOscHandler(7, (data) => {
      const surfaceId = ptyIdRef.current as SurfaceId;
      if (surfaceId) void applyOsc7Cwd(surfaceId, data);
      return true;
    });

    // Terminal bell (\x07). Many in-pane CLI agents — including Claude Code's
    // default "I'm waiting for you" signal — ring the bell rather than emitting
    // an OSC sequence or firing a hook, so an OFF-screen bell is a notification
    // (issue #53). An ON-screen bell is a shell's typing feedback far more often
    // than not, and gets local feedback only (#335) — see utils/terminal-bell.ts.
    // Only the notification is throttled, so a burst of bells (tab-completion
    // with no match) cannot flood the user; the flash and beep answer every
    // keypress, as a real terminal's bell does.
    let lastBellAt = 0;
    terminal.onBell(() => {
      const state = useStore.getState();
      const action = bellAction({
        visible: visibleRef.current,
        windowFocused: document.hasFocus(),
        bellStyle: normalizeBellStyle(state.terminalPrefs.bellStyle),
        bellNotify: state.notificationPrefs.bellNotify,
      });
      if (action === 'flash') {
        flashBell(terminalRef.current);
      } else if (action === 'beep') {
        playBellSound();
      } else if (action === 'notify') {
        const now = Date.now();
        if (now - lastBellAt < 3000) return;
        lastBellAt = now;
        notify(t('terminal.bell', 'Terminal bell'));
      }
    });

    // Prompt boundaries from a plain shell, and the scroll listener that lets
    // an anchored viewport go (issue #207). See registerPromptMarks.
    const promptMarkDisposable = registerPromptMarks(terminal, surfaceId);

    // Who is on the alternate screen, for Reset terminal state (#357). Prompt
    // starts reach it through the OSC 133 handler just registered.
    const altScreenDisposable = surfaceId
      ? trackAlternateScreenOwner(terminal, surfaceId, { notify: dispatchResetNotice })
      : null;

    // OSC 52: clipboard write — emitted by tmux when text is copied (set-clipboard on).
    // navigator.clipboard.writeText() requires a user-gesture context which PTY data
    // callbacks don't have, so we go through Electron's clipboard module via IPC.
    terminal.parser.registerOscHandler(52, (data) => {
      const semi = data.indexOf(';');
      const b64 = semi >= 0 ? data.slice(semi + 1) : data;
      // Ignore read requests (b64 === '?') and empty payloads; otherwise decode
      // and route to Electron's clipboard via IPC. The sequence is consumed
      // (handled) either way.
      if (b64 && b64 !== '?') {
        try {
          // atob() yields a binary (Latin-1) string — one code point per byte.
          // OSC 52 payloads are UTF-8, so decode the bytes as UTF-8; otherwise
          // multi-byte chars (em dash E2 80 94) become mojibake (â€").
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          const text = new TextDecoder('utf-8').decode(bytes);
          if (text) window.wmux?.clipboard?.writeText?.(text);
        } catch { /* best effort */ }
      }
      return true;
    });

    // GPU renderer (WebGL) is attached by the visibility effect below, only
    // while this terminal is actually on screen. Hidden keep-alive tabs stay
    // on xterm's default DOM renderer so the per-process WebGL context cap
    // (~16 in Chromium) is never approached. Past the WebGL budget (or on
    // context loss) visible panes also run on the DOM renderer — xterm 6.0
    // removed the Canvas addon we previously used as a middle tier.

    // Initial fit
    requestAnimationFrame(() => {
      if (isCurrent()) fit();
    });

    // Attach custom key handler for Ctrl+C and Ctrl+V (image paste)
    terminal.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      // User key remaps from `~/.wmux/config.toml` win over everything,
      // including wmux's own shortcuts — that is the point of remapping
      // (issue #146). Routed through terminal.input (→ onData) rather than
      // pty.write so broadcast-input fans a remapped key out like any other.
      if (applyKeyRemap(event, (data) => terminal.input(data, true))) return false;
      if (isBareCtrlLetter(event, 'c', 'KeyC')) {
        // ConPTY pads lines to full width with real spaces — trim them or
        // pasted blocks carry ragged trailing whitespace (issue #102).
        const selection = trimTrailingWhitespace(terminal.getSelection());
        if (selection) {
          navigator.clipboard.writeText(selection).catch(() => {});
          terminal.clearSelection();
          return false;
        }
      }
      // Ctrl+V: main reads the clipboard and tells us what to type. Bare Ctrl
      // only, read off the modifier flags rather than the letter's case: with
      // Caps Lock on, a case test let Ctrl+V through to the PTY as a raw ^V
      // and claimed Ctrl+Shift+V, which the `paste` shortcut pasted again (#453).
      if (isBareCtrlLetter(event, 'v', 'KeyV')) {
        // Prevent the browser 'paste' event — without this, xterm's built-in
        // paste handler ALSO writes the clipboard content through onData,
        // causing the text to appear twice in the terminal.
        event.preventDefault();
        // One round trip. An image, a copied file and plain text are all the
        // same question — 'what should this paste type?' — and only main can
        // answer it, because only main can upload the first two.
        finishInsertion(window.wmux.remote.resolvePaste(surfaceId ?? ''));
        return false; // Prevent default — we handle paste ourselves
      }
      // Shift+Enter → newline for TUI apps (Claude Code, etc). See
      // ./terminal-keys for why this cancels the event as well as returning
      // false (issue #119). Routed through terminal.input() (→ onData) rather
      // than pty.write so broadcast-input mode (issue #64) fans the newline out
      // like any other key.
      if (isShiftEnter(event)) {
        return handleShiftEnter(event, (data) => terminal.input(data, true));
      }
      // Let wmux's own shortcuts escape the terminal.
      //
      // Every global binding lives on a document-level keydown listener
      // (App.tsx's palette, useKeyboardShortcuts, PaneWrapper's find). xterm's
      // _keyDown ends a handled key with cancel(event, true) — preventDefault
      // AND stopPropagation — and it "handles" every bare Ctrl+<letter> by
      // turning it into a control code (Ctrl+N -> ). So the event died at
      // the helper textarea and none of those listeners ever ran: Ctrl+N, +T,
      // +W, +D and +F did nothing while a terminal had focus, and appeared to
      // start working only once focus had moved off it — e.g. right after
      // opening the command palette, whose Ctrl+Shift+P xterm does not claim.
      //
      // Returning false makes _keyDown bail BEFORE cancel(), so the keystroke
      // stays alive and bubbles to document, where the real handler runs and
      // does its own preventDefault (which also suppresses the keypress).
      //
      // Placed last on purpose: config.toml remaps (#146), Ctrl+C copy, Ctrl+V
      // paste and Shift+Enter (#119) are terminal-owned and keep precedence.
      // claimsKeyEvent is the same predicate the document listener uses to
      // decide it will act, so a key can never be released here only to be
      // declined there.
      if (event.type === 'keydown') {
        const { shortcuts, keyboardPrefs } = useStore.getState();
        if (claimsKeyEvent(event, shortcuts, keyboardPrefs)) return false;
      }
      return true;
    });

    // Connect to PTY — either attach to existing (agent-spawned) or create new

    // Runs once xterm has parsed everything written so far, if this mount is still current.
    const afterParsed = (callback: () => void) => {
      terminal.write('', () => { if (isCurrent()) callback(); });
    };
    const attachToPty = (id: string, retained?: RetainedTerminalEvents) => {
      if (!isCurrent()) return;
      liveAttached = true;
      ptyIdRef.current = id;

      // Wire PTY data → xterm
      const onData = (data: string) => {
        if (disposed || xtermRef.current !== terminal) {
          // Never parsed here, but consumed: an unacked byte is a PTY main
          // may hold paused (#484).
          ackDropped(id, data.length);
          return;
        }
        // Fold every DEC private mouse mode change in this chunk into the
        // surface's state, so the wheel handler can tell tmux from a plain
        // shell after a remount AND a remount can restore the ENCODING too.
        //
        // The previous form tested two single-mode regexes with an `else if`,
        // which missed three real shapes: a combined `ESC[?1002;1006h` (the
        // usual spelling) registered only one mode; a chunk that disabled and
        // re-enabled saw only the first; and the encoding had nowhere to be
        // recorded at all, which is the actual defect in issue #164.
        // See utils/mouse-modes.ts.
        applyMouseModeSequences(mouseModesFor(id), data);
        // Cheapest possible "did anything change?" for screen detection, which
        // would otherwise re-read and re-match an unchanged buffer several
        // times a second on every idle pane. One integer add per chunk; the
        // detection loop compares it against what it last scanned.
        surfaceOutputSeq.set(id, (surfaceOutputSeq.get(id) ?? 0) + 1);
        // Acked once parsed, which is what lets main pause a PTY whose output
        // this window is too far behind on (#484, utils/pty-ack.ts).
        writeAndAck(id, data, (d, cb) => terminal.write(d, cb));
        // Hold an anchored viewport against the scroll this write just caused
        // (issue #207). Returns immediately for the surfaces that are not
        // anchored, which is nearly all of them nearly all of the time; the
        // correction itself is coalesced into one animation frame, so a PTY
        // writing at full speed costs at most 60 corrections a second.
        notePromptOutput(id, resolveSurfaceTerminal);
      };

      // Wire PTY exit → inform user; also auto-heal a stuck "Running" badge
      // (see clearStuckRunningState).
      const onExit = (_code: number) => {
        if (!isCurrent()) return;
        // Undo whatever the dead application left set BEFORE announcing the
        // exit, so the announcement itself lands on the normal buffer in
        // default colours rather than inside the corpse of an alt screen
        // (issue #175). Nothing here is written to the PTY — there is no PTY.
        resetTerminalModes(terminal);
        forgetAlternateScreen(id);
        terminal.writeln('\r\n\x1b[2m[process exited]\x1b[0m');
        forgetPtyAck(id);
        clearStuckRunningState(id);
        forgetProgressTurn(id);
        // An exited process can't be making progress — drop any leftover
        // OSC 9;4 indicator (same stuck-badge reasoning as above).
        useStore.getState().setSurfaceProgress(id, null);
        // Same reasoning again for the sidebar's PR badge: the shell that
        // reported it is gone, and the tab it left behind can no longer
        // retract its own claim. Ownership-gated inside, so this is a no-op
        // for every pane that wasn't the one holding the badge.
        useStore.getState().clearPrForSurface(id as SurfaceId);
        // Mouse modes belong to the application that asked for them, and it is
        // gone. Keeping them would replay tracking into the next terminal on
        // this surface — a plain shell that never requested it — and would also
        // let the map grow one entry per surface for the life of the process.
        // This must stay AFTER resetTerminalModes: the replay cache and the
        // emulator have to be cleared together or a remount re-asserts the
        // modes we just dropped.
        surfaceMouseModes.delete(id);
        // The wheel accumulator is keyed the same way and has the same
        // unbounded-growth problem, so it is dropped on the same path rather
        // than only on `wmux:reset-terminal` — a surface that dies without
        // ever being reset would otherwise leave its remainder behind for the
        // life of the process. Dropping it is also correct on its own terms:
        // a fraction of a line owed to a scroll gesture aimed at a dead
        // process should not be paid out to whatever opens here next.
        wheelLineAccum.delete(id);
        // A dead process cannot produce the output an anchor is holding back,
        // so holding the viewport off the bottom would hide the "[process
        // exited]" line this handler just wrote — the one thing the user most
        // needs to see. The prompt LOG survives (the outline is still worth
        // reading over a finished session); only the anchor is released.
        releaseAnchor(id, terminal);
      };

      if (retained) {
        cleanupFnsRef.current.push(retained.attach(onData, onExit, afterParsed));
      } else {
        cleanupFnsRef.current.push(window.wmux.pty.onData(id, onData), window.wmux.pty.onExit(id, onExit));
      }

      // Measure again after preparation; an observer's earlier dimensions may
      // predate history replay or a resize while its drawing was held.
      if (!retained?.exited) scheduleInitialResize(id, fit, fitAddon, ptyIdRef, replayHold);

      // Deferred visual safety-net (see scheduleDeferredRepaint).
      const deferredResizeId = scheduleDeferredRepaint(terminal);
      cleanupFnsRef.current.push(() => clearTimeout(deferredResizeId));
    };

    // Startup commands (quick-launch profiles, restore's `claude --resume`)
    // are delivered by the MAIN process for every shell — baked into
    // PowerShell's integration, or typed once the shell has drawn a prompt
    // (src/main/startup-commands.ts). This used to type them itself on a
    // blind 600 ms timer for any shell main had not consumed them for, which
    // is exactly the "pty created = shell listening" assumption #251 is about:
    // cmd took 372 ms to be ready on the reporter's machine, pwsh 1.5 s.

    // A shell spec that could not be resolved used to fall back to the default
    // shell with nothing but a console.warn in main (#252): a Settings choice
    // wmux could not honour looked exactly like one it ignored. Say so in the
    // pane, once, before the shell's own output.
    const noteShellFallback = (created: { shell: string; shellFallbackFrom?: string }) => {
      if (!created.shellFallbackFrom) return;
      terminal.writeln(`\x1b[33m[wmux] shell "${created.shellFallbackFrom}" was not found; started ${created.shell} instead.\x1b[0m`);
    };

    // Resolve effective shell: explicit (workspace) > user default preference > main-process fallback.
    // Read prefs at spawn time so changing the default later doesn't re-spawn live PTYs.
    const effectiveShell = withPreference(shell, useStore.getState().workspacePrefs.defaultShell);

    // Same rule for the directory (issue #205): the surface's own cwd wins —
    // a split inheriting its parent, "Open in wmux", `--cwd`, a restored
    // session — and the preference only fills the hole that was otherwise left
    // to node-pty's default (wherever wmux.exe was launched from). Read at
    // spawn time for the same reason as the shell: changing it must not
    // re-spawn the PTYs already running. Left as the user typed it; `~` and
    // `%VAR%` are expanded in the main process by resolveSpawnCwd.
    const effectiveCwd = withPreference(cwd, useStore.getState().workspacePrefs.defaultCwd);

    connectTerminalWithHistory({
      terminal, surfaceId, bridge: window.wmux?.terminalHistory, hold: replayHold,
      signal: preparation.signal, isCurrent, events: window.wmux.pty,
      has: surfaceId && window.wmux.pty.has ? () => window.wmux.pty.has(surfaceId) : undefined,
      fit,
      create: (inheritCursor) => {
        // Cursor inheritance needs the geometry replay actually finished at,
        // including hidden panes where dimensions cannot currently be measured.
        const { cols, rows } = inheritCursor ? terminal : proposeInitialDims(fitAddon);
        const spawnCommands = surfaceId && window.wmux.pty.has ? withClaudeResume({
          base: startupCommandsRef.current,
          surfaceId,
          claudeSessionId: claudeSessionIdRef.current,
          enabled: useStore.getState().workspacePrefs.restoreClaudeSessions,
          codexSessionId: codexSessionIdRef.current,
          codexEnabled: useStore.getState().workspacePrefs.restoreCodexSessions,
          opencodeSessionId: opencodeSessionIdRef.current,
          opencodeEnabled: useStore.getState().workspacePrefs.restoreOpencodeSessions,
          agySessionId: agySessionIdRef.current,
          agyEnabled: useStore.getState().workspacePrefs.restoreAgySessions,
          qwenSessionId: qwenSessionIdRef.current,
          qwenEnabled: useStore.getState().workspacePrefs.restoreQwenSessions,
          ompSessionId: ompSessionIdRef.current,
          ompEnabled: useStore.getState().workspacePrefs.restoreOmpSessions,
          piSessionFile: piSessionFileRef.current,
          piEnabled: useStore.getState().workspacePrefs.restorePiSessions,
          shell: effectiveShell,
        }) : startupCommandsRef.current;
        const env = resumeSpawnEnv({
          base: startupCommandsRef.current,
          spawnCommands,
          env: envRef.current ?? {},
          claudeSessionId: claudeSessionIdRef.current,
          claudeConfigDir: claudeConfigDirRef.current,
        });
        return window.wmux.pty.create({ shell: effectiveShell, cwd: effectiveCwd,
          env, surfaceId, startupCommands: spawnCommands, cols, rows,
          conptyInheritCursor: inheritCursor }) as
          Promise<{ id: string; shell: string; launchShell: string; reused: boolean; shellFallbackFrom?: string }>;
      },
      captureCompleted: () => ({ text: serializeRemountSnapshot(serializeAddon), cols: terminal.cols, rows: terminal.rows }),
      restoreLive: restoreSurfaceState,
      attach: (id, created, retained) => {
        if (created) {
          setResolvedShellForSurface(surfaceId, created.shell, created.launchShell);
          noteShellFallback(created);
        }
        attachToPty(id, retained);
      },
      abandoned: (created) => {
        // An in-flight create cannot be recalled. Kill only a genuinely new,
        // now-closed surface, never a PTY a replacement mount may have adopted.
        const open = surfaceId && useStore.getState().workspaces.some((ws) => !ws.asleep && treeHasSurface(ws.splitTree, surfaceId));
        const replacement = surfaceId && surfaceTerminalRegistry.get(surfaceId);
        if (!created.reused && !open && (!replacement || replacement === terminal)) window.wmux.pty.kill(created.id);
      },
      report: reportTerminalHistoryFailure,
    }).catch((err: unknown) => {
      if (isCurrent()) terminal.writeln(`\r\n\x1b[31m[failed to create PTY: ${err}]\x1b[0m`);
    });

    // Wire xterm input → PTY
    const dataDisposable = terminal.onData((data: string) => {
      if (!isCurrent() || !liveAttached || replayHold.isHolding || !ptyIdRef.current) return;
      // Broadcast-input mode (issue #64, tmux synchronize-panes): fan keystrokes
      // out to every terminal pane in the workspace that owns this surface. Only
      // the focused terminal's onData fires, so this is the single source pane.
      const st = useStore.getState();
      if (st.broadcastInputActive && surfaceId && !dictationDelivery.isTargeted(surfaceId)) {
        const ws = st.workspaces.find((w) => treeHasSurface(w.splitTree, surfaceId));
        if (ws) {
          for (const id of collectActiveTerminalSurfaceIds(ws.splitTree)) {
            window.wmux.pty.write(id, data);
          }
          return;
        }
      }
      window.wmux.pty.write(ptyIdRef.current, data);
    });

    // ResizeObserver to auto-fit and relay size to PTY (debounced to prevent IPC spam)
    let resizeRaf: number | null = null;
    const resizeObserver = new ResizeObserver(() => {
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = null;
        if (!isCurrent()) return;
        fit();
        const dims = replayHoldRef.current.isHolding ? null : fitAddon.proposeDimensions();
        if (dims) {
          if (ptyIdRef.current) {
            window.wmux.pty.resize(ptyIdRef.current, dims.cols, dims.rows);
          }
        }
        // Mark rows dirty after layout change for plain shells. fit() updates
        // xterm's dimensions but doesn't schedule a repaint, so the renderer
        // won't update until the next keypress — leaving the terminal visually
        // frozen after an adjacent pane is closed/resized.
        // Skip for mouse-enabled apps (tmux, vim…): they receive SIGWINCH from the
        // pty.resize() call above and redraw themselves. A premature refresh here
        // would paint stale/clipped buffer content before their redraw arrives.
        if (!surfaceId || !isMouseTracking(surfaceMouseModes.get(surfaceId))) {
          try { terminal.refresh(0, terminal.rows - 1); } catch { /* best effort */ }
        }
      });
    });

    resizeObserver.observe(terminalRef.current);

    // Cleanup
    return () => {
      // Mark disposed FIRST so any async callback that fires during/after
      // teardown (late pty.create().then, buffered write, queued rAF) bails out
      // before touching the soon-to-be-disposed terminal.
      disposed = true;
      preparation.abort();
      if (surfaceId && terminalCloseCancellations.get(surfaceId) === cancelClosed) terminalCloseCancellations.delete(surfaceId);
      resizeObserver.disconnect();
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
      dataDisposable.dispose();
      titleDisposable?.dispose();
      screenEventsDisposable?.dispose();
      promptMarkDisposable?.dispose();
      altScreenDisposable?.dispose();

      // Release every marker this terminal owned (issue #207).
      //
      // Markers belong to the emulator being disposed below and cannot outlive
      // it — but note what this does NOT do: the prompt entries stay in the
      // store, now with stale `line` values. That is deliberate and it is the
      // honest half of the trade. A remount replays the buffer as serialized
      // TEXT (see snapshotSurfaceBuffer), which carries no markers, so those
      // prompts are genuinely no longer jumpable; the outline keeps listing
      // them and disables the jump rather than scrolling somewhere arbitrary.
      if (surfaceId) forgetPromptLog(surfaceId);

      // Run all IPC unsubscribe functions
      for (const fn of cleanupFnsRef.current) {
        fn();
      }
      cleanupFnsRef.current = [];

      // Do NOT kill the PTY here — only explicit close (handleCloseSurface)
      // kills PTYs. This allows tree restructuring (closing an adjacent pane)
      // to re-mount this component without losing the terminal session.

      // Snapshot the buffer before disposal so a remount can replay it
      // (see snapshotSurfaceBuffer).
      if (liveAttached) snapshotSurfaceBuffer(surfaceId, serializeAddon, terminal);
      stopHistoryObservation();
      releaseDictation();

      // Drop the read-screen registry entry — but only if it still points at
      // THIS terminal (StrictMode re-setup may already have registered the
      // replacement instance under the same surfaceId).
      if (surfaceId && surfaceTerminalRegistry.get(surfaceId) === terminal) {
        surfaceTerminalRegistry.delete(surfaceId);
        surfaceSerializerRegistry.delete(surfaceId);
      }

      // Drop any progress indicator. A remount loses the addon's parser state
      // (buffer replay doesn't re-emit OSC 9;4), so keeping the entry would
      // strand a stale bar; the app re-reports on its next progress write.
      if (surfaceId) {
        useStore.getState().setSurfaceProgress(surfaceId, null);
      }

      // Release the GPU renderer (and its WebGL budget slot) before disposing
      widthRebuildRef.current?.cancel();
      rendererRef.current?.dispose();
      rendererRef.current = null;

      // End any mouse gesture that is still in flight before disposing.
      //
      // xterm 6.0.0 attaches its drag listeners to the DOCUMENT on mousedown
      // and removes them on mouseup, and those transient listeners are not
      // owned by the terminal's disposable store — so a gesture that spans a
      // remount survives Terminal.dispose(). The next mousemove/mouseup then
      // runs getMouseReportCoords against a disposed RenderService and throws
      // "Cannot read properties of undefined (reading 'dimensions')", once per
      // event for as long as the button is held (issue #164, and upstream
      // xtermjs/xterm.js#6070).
      //
      // Synthesising the mouseup lets xterm's own handler run and unregister
      // itself while the terminal is still alive, which is the same teardown it
      // would have done had the user released the button first. The upstream
      // fix (#6019) makes those listeners disposable, but it is not in stable
      // 6.0.0 — this can go when it ships.
      //
      // Safe to send unconditionally: with no gesture in flight there is no
      // listener and the event goes nowhere.
      try {
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      } catch { /* jsdom-less environments and exotic hosts — nothing to end */ }

      // Dispose terminal
      terminal.dispose();
      markTerminalDisposed(terminal);
      xtermRef.current = null;
      ptyIdRef.current = null;
    };
  }, []);

  // Paste delegated from the keyboard-shortcut handler — the configurable
  // `paste` action, Ctrl+Shift+V by default.
  //
  // Goes through the SAME resolver as Ctrl+V. It used to read only text, so
  // the two bindings quietly meant different things: with a screenshot or an
  // Explorer-copied file on the clipboard, Ctrl+V uploaded it and
  // Ctrl+Shift+V did nothing at all. There is no reason for them to differ —
  // Shift is not an invert modifier here (it cannot be, it is part of the
  // binding), so both are plain "paste whatever is on the clipboard".
  useEffect(() => {
    const handler = async (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.surfaceId !== surfaceId) return;
      if (!xtermRef.current || !ptyIdRef.current) return;
      finishInsertion(window.wmux.remote.resolvePaste(surfaceId ?? ''));
    };
    document.addEventListener('wmux:paste-terminal', handler);
    return () => document.removeEventListener('wmux:paste-terminal', handler);
  }, [surfaceId]);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (!surfaceId || detail?.surfaceId !== surfaceId) return;
      const term = xtermRef.current;
      if (!term || replayHoldRef.current.isHolding) return;
      // The prompt list stays; its markers and anchor go, a prompt in progress
      // is re-based, and ConPTY is cleared before xterm (utils/terminal-clear.ts).
      clearTerminalBuffer(term, surfaceId, ptyIdRef.current, window.wmux?.pty?.clear);
    };
    document.addEventListener('wmux:clear-terminal-buffer', handler);
    return () => document.removeEventListener('wmux:clear-terminal-buffer', handler);
  }, [surfaceId]);

  // Manual pane recovery (issue #175). The PTY-exit path above handles the case
  // where wmux can see the application die; this handles the one where it
  // cannot — a TUI that crashed *inside* a still-running shell. wmux has no
  // signal for that (the PTY is alive and quiet, which is also what a healthy
  // idle shell looks like), so the user has to say so, which is exactly the
  // "provide a keybinding to force-reset the pane state" the issue asked for.
  //
  // Guarded on the PTY being present rather than on it having exited: after an
  // exit the modes are already reset, and re-running it would be a no-op that
  // still moved the cursor through the DECSC/DECRC sandwich.
  //
  // The program that entered the alternate screen may still be running and will
  // never re-send ?1049h (#347), so whether to leave it is decided per surface
  // in applyManualReset (#357): leave once a shell has prompted there, keep while
  // a program may be drawing, force on a second press or from the palette.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.surfaceId !== surfaceId) return;
      const term = xtermRef.current;
      if (!term || !ptyIdRef.current || replayHoldRef.current.isHolding) return;
      if (!surfaceId) {
        resetTerminalModes(term, { keepAlternateScreen: true });
        return;
      }
      applyManualReset(term, surfaceId, {
        forceLeave: detail?.leaveAlternateScreen === true,
        notify: dispatchResetNotice,
      });
      // Drop the replay cache too, or the next remount puts the modes straight
      // back — same coupling as the exit path.
      surfaceMouseModes.delete(surfaceId);
      wheelLineAccum.delete(surfaceId);
    };
    document.addEventListener('wmux:reset-terminal', handler);
    return () => document.removeEventListener('wmux:reset-terminal', handler);
  }, [surfaceId]);

  // `[wmux] …` notices from a workspace manifest (#284): a pane held back by
  // `after`/`waitFor`, or one whose wait gave up. Written to xterm, never the
  // PTY. A notice can beat the pane's first mount (the workspace was created a
  // frame ago), so it is parked per surface and drained once xterm exists.
  useEffect(() => {
    if (!surfaceId || !xtermRef.current) return;
    for (const text of pendingPaneNotices.get(surfaceId) ?? []) writePaneNotice(xtermRef.current, text);
    pendingPaneNotices.delete(surfaceId);
  }, [surfaceId]);

  // Re-apply prompt highlights when their preferences change (issue #207).
  //
  // A decoration is built once, at the moment its prompt was recorded, from the
  // preferences as they were then — so without this, switching the highlight on
  // did nothing visible until the user's NEXT prompt, which reads as a dead
  // toggle rather than as a delayed one. Depends on the individual fields
  // rather than on the prefs object: the object identity changes on every
  // unrelated preference edit, and rebuilding every decoration in the window
  // because someone moved a colour picker in another section is exactly the
  // over-invalidation issue #141 was about.
  useEffect(() => {
    const term = xtermRef.current;
    if (!term || !surfaceId) return;
    // A decoration's overview-ruler tick is only painted when the TERMINAL has a
    // ruler width — xterm sizes that canvas from `options.overviewRuler.width`
    // and its own typings say "This must be set in order to see the overview
    // ruler". Without it the `ruler` preference was a switch that drew nothing.
    // Set before the decorations are rebuilt below, so the first repaint already
    // has somewhere to paint.
    term.options.overviewRuler = promptPrefs.enabled && promptPrefs.ruler
      ? { width: PROMPT_RULER_WIDTH }
      : undefined;
    refreshHighlights(term, surfaceId);
  }, [surfaceId, promptPrefs.enabled, promptPrefs.highlight, promptPrefs.highlightColor, promptPrefs.ruler]);

  // Let go of every held viewport when the feature — or anchoring alone — is
  // switched off (issue #207 review).
  //
  // Turning the producer off only stops NEW anchors. A pane that was already
  // held stayed held, with the pill still on it, and nothing in the Settings
  // panel the user had just used explained why. Global rather than per-surface
  // because the preference is global and every pane must come back at once;
  // running it from each pane's copy of this effect would be harmless but N
  // times redundant, so it is guarded on there being anything to release.
  useEffect(() => {
    if (promptPrefs.enabled && promptPrefs.anchor) return;
    releaseAllAnchors(resolveSurfaceTerminal);
  }, [promptPrefs.enabled, promptPrefs.anchor]);

  // Apply theme + font whenever the resolved scheme or prefs change.
  // Keeps terminals reactive: changing the global theme in Settings, or
  // assigning a per-pane `--color-scheme`, repaints without recreation.
  useEffect(() => {
    const term = xtermRef.current;
    if (!term) return;
    let cancelled = false;
    fetchTheme(schemeName).then((base) => {
      if (cancelled || xtermRef.current !== term) return;
      const theme = buildXtermTheme(base, userScheme, bgAlpha);
      // Apply transparency first so the theme update also invalidates WebGL's render model.
      term.options.allowTransparency = terminalNeedsTransparency(theme.background);
      term.options.theme = theme;
      // xterm paints the theme background on .xterm-scrollable-element, which
      // sits INSIDE .xterm's 2px padding — so over a translucent window that
      // padding was a fully see-through frame around every pane. Publishing the
      // exact colour the terminal just took lets the container fill it, and it
      // is per-pane on purpose: a pane with its own --color-scheme has to match
      // itself, not the global theme.
      terminalRef.current?.style.setProperty('--wmux-term-bg', theme.background ?? 'transparent');
    });
    // Font + cursor + scrollback can be applied synchronously.
    term.options.fontFamily = prefs.fontFamily || term.options.fontFamily;
    term.options.fontSize = paneFontSize(prefs.fontSize || 13, fontZoom);
    term.options.cursorStyle = prefs.cursorStyle || term.options.cursorStyle;
    term.options.cursorBlink = prefs.cursorBlink ?? term.options.cursorBlink;
    const scrollback = prefs.scrollbackLines || term.options.scrollback;
    if (term.options.scrollback !== scrollback) {
      term.options.scrollback = scrollback;
      terminalHistoryCheckpoints.lineLimitChanged(term);
    }
    // A font change alters the cell size, so the same viewport now fits a
    // different col/row count. Refit and tell the PTY (SIGWINCH) or apps
    // anchored to the bottom row (prompts, TUIs) end up past the viewport
    // with no way to scroll to them (issue #82). Hidden terminals are
    // handled by the visibility effect's refit on show.
    let raf: number | null = null;
    if (visible) {
      raf = requestAnimationFrame(() => {
        if (!xtermRef.current) return;
        fit();
        const dims = replayHoldRef.current.isHolding ? null : fitAddonRef.current?.proposeDimensions();
        if (dims && ptyIdRef.current) {
          window.wmux.pty.resize(ptyIdRef.current, dims.cols, dims.rows);
        }
        try { xtermRef.current.refresh(0, xtermRef.current.rows - 1); } catch { /* no-op */ }
      });
    }
    return () => {
      cancelled = true;
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [schemeName, userScheme, bgAlpha, prefs.fontFamily, prefs.fontSize, fontZoom, prefs.cursorStyle, prefs.cursorBlink, prefs.scrollbackLines, visible]);

  // Refit + force-repaint when terminal becomes visible again (tab/workspace switch).
  // A canvas inside a visibility:hidden ancestor skips paint frames; on return we
  // must trigger an explicit refresh() so the buffer re-draws to the canvas.
  // Also: when this pane is the active one in the now-visible workspace,
  // pull DOM focus back onto xterm's textarea. Without this, after switching
  // sessions keystrokes still target the previously-focused (now hidden)
  // terminal and the new session looks frozen.
  useEffect(() => {
    // A hidden terminal still parses its output, but xterm only stops drawing
    // it once it is off screen (utils/terminal-render-pause.ts).
    setTerminalRenderPaused(terminalRef.current, !visible);
    // A hidden pane must not keep scrolling (#248): rAF would stall anyway, but
    // it would resume the fling on the way back into view — a pane that moves
    // by itself when the user returns to it.
    // An armed prompt anchor must not engage in a pane nobody is reading, and
    // one that holds where IT put the view lets go as the user leaves, so the
    // pane follows again (utils/prompt-anchor.ts, `unattended`). First, so a
    // hidden pane records itself below as following.
    const attended = visible && focused;
    if (surfaceId) {
      setAnchorAttended(surfaceId, attended);
      if (!attended && isAnchorAutoHeld(surfaceId)) releaseAnchor(surfaceId, xtermRef.current ?? undefined);
    }
    if (!visible) {
      cancelFlingRef.current?.();
      // A hidden terminal has released WebGL; showing it again loads a fresh one.
      widthRebuildRef.current?.cancel();
      // Recorded once, as it goes hidden: a later run while still hidden (a
      // focus change) would read a viewport the hidden resize already moved.
      const buf = xtermRef.current?.buffer.active;
      if (followOnRevealRef.current === null && buf) followOnRevealRef.current = isFollowingOutput(buf);
    }
    // Track the nested rAFs so they can be cancelled if the terminal is hidden
    // or unmounted before they fire. Otherwise (notably under StrictMode's
    // double-mount) they run fit()/resize/refresh on a disposed terminal and
    // throw from Viewport.syncScrollArea ("...reading 'dimensions'").
    let raf1: number | null = null;
    let raf2: number | null = null;
    if (visible && fitAddonRef.current && xtermRef.current) {
      const term = xtermRef.current;
      // Attach the GPU renderer on show (WebGL → DOM). A DOM fallback handle
      // is kept across hides to avoid attach churn; only WebGL is released on
      // hide to return its context to the budget.
      if (!rendererRef.current) {
        rendererRef.current = attachVisibleRenderer(term);
      }
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          // The terminal may have been disposed between scheduling and firing.
          if (!xtermRef.current) return;
          fit();
          const dims = replayHoldRef.current.isHolding ? null : fitAddonRef.current?.proposeDimensions();
          if (dims && ptyIdRef.current) {
            window.wmux.pty.resize(ptyIdRef.current, dims.cols, dims.rows);
          }
          // After fit(), which is the last resize this show makes. A pane that
          // was following when hidden follows again, even if a resize while
          // hidden latched xterm's user-scroll state (utils/reveal-follow.ts).
          const wasFollowing = followOnRevealRef.current;
          followOnRevealRef.current = null;
          if (shouldFollowOnReveal(wasFollowing, !!surfaceId && isAnchorEngaged(surfaceId))) {
            try { term.scrollToBottom(); } catch { /* no-op */ }
          }
          try { term.refresh(0, term.rows - 1); } catch { /* no-op */ }
          // Refocusing the pane must not take the caret away from an overlay
          // that owns it (issue #207). Child effects commit before parent ones,
          // so the prompt outline focuses its filter box first and this — two
          // frames later — always won, leaving a visibly open panel where
          // Escape, the arrows and Enter went to the shell instead. Gated here
          // rather than by having the overlay re-grab focus, because two
          // components racing for the caret is the bug, not the fix.
          const outlineOwnsFocus = !!surfaceId
            && useStore.getState().promptOutlineSurface === surfaceId;
          if (focused && !outlineOwnsFocus) {
            try { term.focus(); } catch { /* no-op */ }
          }
        });
      });
    } else if (!visible && rendererRef.current?.kind === 'webgl') {
      // Hidden: free the WebGL context. The default DOM renderer takes over
      // for background writes; we re-attach WebGL when shown again.
      rendererRef.current.dispose();
      rendererRef.current = null;
    }
    return () => {
      if (raf1 !== null) cancelAnimationFrame(raf1);
      if (raf2 !== null) cancelAnimationFrame(raf2);
    };
  }, [visible, focused, attachGeneration]);

  // The attended set outlives a terminal only if something removes it.
  useEffect(() => () => {
    if (surfaceId) setAnchorAttended(surfaceId, true);
  }, [surfaceId]);

  return { terminalRef, fit, xtermRef, searchAddonRef, ptyIdRef };
}
