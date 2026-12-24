import { StateCreator } from 'zustand';
import { QuickLaunchProfile, SavedLayout } from '../../shared/types';
import { DEFAULT_INACTIVE_PANE_DIM_PCT } from '../../shared/inactive-pane-dim';
import { DEFAULT_FOCUSED_PANE_BORDER_PCT } from '../../shared/focused-pane-border';
import { INDEX_MODIFIER_CHOICES, IndexModifiers, reconcileIndexModifiers } from '../utils/index-shortcuts';
import { bindingsEqual } from '../utils/shortcut-binding';
import type { BellStyle } from '../utils/terminal-bell';
import type { RightClickMode } from '../utils/terminal-right-click';
import type { WorkspaceLayout } from './split-utils';
import {
  Language,
  applyUserLocales,
  detectDefaultLanguage,
  getLocaleRevision,
  isLanguage,
} from '../i18n/core';

// ─── Persistence helpers (issue #12 + issue #15 + issue #19) ─────────────────
// Zustand has no persistence middleware here, so any pref that lives only in
// state resets on every launch — which made "Default shell" (issue #12) and
// theme/font/shortcut customizations (issue #15) feel broken.
//
// Settings used to live in renderer localStorage, but localStorage is scoped to
// the page origin. wmux ships as a portable zip extracted to a new folder per
// version, so the production `file://` origin changes between versions and
// Chromium buckets storage by that path — font/theme customizations appeared to
// reset on every update (issue #19). We now persist through the main process to
// %APPDATA%\wmux\settings.json (stable across updates), and migrate any existing
// localStorage values forward on first launch.

const STORAGE_KEYS = {
  workspacePrefs:    'wmux-workspace-prefs',
  terminalPrefs:     'wmux-terminal-prefs',
  sidebarPrefs:      'wmux-sidebar-prefs',
  notificationPrefs: 'wmux-notification-prefs',
  browserPrefs:      'wmux-browser-prefs',
  shortcuts:         'wmux-shortcuts',
  shortcutDefaults:  'wmux-shortcut-defaults',
  quickLaunchProfiles: 'wmux-quick-launch-profiles',
  savedLayouts:      'wmux-saved-layouts',
  language:          'wmux-language',
  appearancePrefs:   'wmux-appearance-prefs',
  keyboardPrefs:     'wmux-keyboard-prefs',
  promptPrefs:       'wmux-prompt-prefs',
} as const;

// Read the whole settings file once at module load (synchronous IPC). The
// preload runs before this module, so window.wmux is already available. In
// non-Electron contexts (tests) this is absent and we fall back to localStorage.
function readFileSnapshot(): Record<string, any> {
  try {
    const snap = (globalThis as any).window?.wmux?.settings?.getAllSync?.();
    return snap && typeof snap === 'object' ? snap : {};
  } catch {
    return {};
  }
}

const FILE_SETTINGS = readFileSnapshot();

function loadPersisted<T>(key: string): Partial<T> {
  // File store is the source of truth; fall back to legacy localStorage and
  // migrate it forward so existing users keep their customizations.
  const fromFile = FILE_SETTINGS[key];
  if (fromFile && typeof fromFile === 'object') return fromFile as Partial<T>;
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      try { (globalThis as any).window?.wmux?.settings?.set?.(key, parsed); } catch { /* no-op */ }
      return parsed;
    }
    return {};
  } catch {
    return {};
  }
}

// Array-valued settings (e.g. quick-launch profiles) need their own loader:
// loadPersisted returns {} for a missing key, which isn't a usable array.
function loadPersistedArray<T>(key: string): T[] {
  const raw = FILE_SETTINGS[key];
  if (Array.isArray(raw)) return raw as T[];
  try {
    const ls = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    if (ls) {
      const parsed = JSON.parse(ls);
      if (Array.isArray(parsed)) {
        try { (globalThis as any).window?.wmux?.settings?.set?.(key, parsed); } catch { /* no-op */ }
        return parsed as T[];
      }
    }
  } catch { /* fall through */ }
  return [];
}

// Scalar-valued settings (the UI language, issue #56) need their own loader:
// loadPersisted returns {} for a missing key, which isn't a usable string. Falls
// back to the OS/browser locale on first launch, then English.
function loadPersistedLanguage(): Language {
  const fromFile = FILE_SETTINGS[STORAGE_KEYS.language];
  let candidate = typeof fromFile === 'string' ? fromFile : '';
  if (!candidate) {
    try {
      const ls = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEYS.language) : null;
      if (ls) {
        candidate = ls;
        try { (globalThis as any).window?.wmux?.settings?.set?.(STORAGE_KEYS.language, ls); } catch { /* no-op */ }
      }
    } catch { /* localStorage unavailable */ }
  }
  // isLanguage() derives from the i18n registry: a newly shipped language is
  // accepted here automatically instead of silently resetting on next launch.
  if (isLanguage(candidate)) return candidate;
  return detectDefaultLanguage();
}

function persist<T>(key: string, value: T): void {
  try { (globalThis as any).window?.wmux?.settings?.set?.(key, value); } catch { /* no-op */ }
  // Keep a localStorage mirror as a harmless dev/non-Electron fallback.
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // localStorage unavailable (private mode, quota exceeded) — ignore
  }
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ShortcutBinding {
  key: string; // Empty means explicitly unbound; deleting the entry would restore its default.
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export type ShortcutAction =
  | 'newWorkspace'
  | 'newWindow'
  | 'closeWorkspace'
  | 'closeWindow'
  | 'openFolder'
  | 'toggleSidebar'
  | 'nextWorkspace'
  | 'prevWorkspace'
  | 'renameSurface'
  | 'renameWorkspace'
  | 'splitRight'
  | 'splitDown'
  | 'splitBrowserRight'
  | 'splitBrowserDown'
  | 'toggleZoom'
  | 'focusLeft'
  | 'focusRight'
  | 'focusUp'
  | 'focusDown'
  | 'closeSurfaceOrPane'
  | 'newSurface'
  | 'nextSurface'
  | 'prevSurface'
  | 'jumpToUnread'
  | 'jumpToBlocked'
  | 'openAgentNavigator'
  | 'openHub'
  | 'showNotifications'
  | 'flashFocused'
  | 'openBrowser'
  | 'browserDevTools'
  | 'browserConsole'
  | 'find'
  | 'copyMode'
  | 'copy'
  | 'paste'
  | 'fontSizeIncrease'
  | 'fontSizeDecrease'
  | 'fontSizeReset'
  | 'openSettings'
  | 'commandPalette'
  | 'openMarkdownPanel'
  | 'openDiffPanel'
  // ─── issue #362 ───────────────────────────────────────────────────────────
  | 'openGitPanel'
  // ─── issue #64: high-value additions ──────────────────────────────────────
  | 'reopenClosedSurface'
  | 'findNext'
  | 'findPrevious'
  | 'resizePaneLeft'
  | 'resizePaneRight'
  | 'resizePaneUp'
  | 'resizePaneDown'
  | 'broadcastInput'
  | 'togglePinWorkspace'
  | 'markWorkspaceRead'
  | 'toggleShortcutCheatSheet'
  // ─── issue #116 ───────────────────────────────────────────────────────────
  | 'toggleMarkdownSource'
  // ─── issue #175 ───────────────────────────────────────────────────────────
  | 'resetTerminal'
  | 'clearTerminalBuffer'
  // ─── file explorer panel ──────────────────────────────────────────────────
  | 'toggleExplorer'
  | 'toggleDictation'
  // ─── issue #473: the password lock ────────────────────────────────────────
  | 'lockApp'
  // ─── issue #207: the prompt log and its four consumers ────────────────────
  | 'togglePromptOutline'
  | 'togglePinnedPrompt'
  | 'followOutput'
  | 'refreshSurface';

// ─── Default shortcuts ────────────────────────────────────────────────────────

export const DEFAULT_SHORTCUTS: Record<ShortcutAction, ShortcutBinding> = {
  newWorkspace:      { key: 'n', ctrl: true },
  newWindow:         { key: 'n', ctrl: true, shift: true },
  closeWorkspace:    { key: 'w', ctrl: true, shift: true },
  closeWindow:       { key: 'F4', alt: true },
  openFolder:        { key: 'o', ctrl: true },
  toggleSidebar:     { key: 'b', ctrl: true },
  nextWorkspace:     { key: 'PageDown', ctrl: true },
  prevWorkspace:     { key: 'PageUp', ctrl: true },
  renameSurface:     { key: 'F2', ctrl: true },
  renameWorkspace:   { key: 'F2', ctrl: true, shift: true },
  splitRight:        { key: 'd', ctrl: true },
  splitDown:         { key: 'd', ctrl: true, shift: true },
  splitBrowserRight: { key: 'd', ctrl: true, alt: true },
  splitBrowserDown:  { key: 'd', ctrl: true, alt: true, shift: true },
  toggleZoom:        { key: 'Enter', ctrl: true, shift: true },
  focusLeft:         { key: 'ArrowLeft', ctrl: true, alt: true },
  focusRight:        { key: 'ArrowRight', ctrl: true, alt: true },
  focusUp:           { key: 'ArrowUp', ctrl: true, alt: true },
  focusDown:         { key: 'ArrowDown', ctrl: true, alt: true },
  closeSurfaceOrPane:{ key: 'w', ctrl: true },
  newSurface:        { key: 't', ctrl: true },
  // Browser-style tab cycling (#249). Was Ctrl+Shift+] / Ctrl+Shift+[ through
  // 2.13.x; existing users are moved over by SHORTCUT_PROMOTIONS below, and
  // only if they still hold those old defaults. Ctrl+Tab needed a line in
  // isSafeToIntercept to be claimable over a terminal at all.
  nextSurface:       { key: 'Tab', ctrl: true },
  prevSurface:       { key: 'Tab', ctrl: true, shift: true },
  jumpToUnread:     { key: 'u', ctrl: true, shift: true },
  showNotifications: { key: 'n', ctrl: true, alt: true },
  flashFocused:      { key: 'f', ctrl: true, alt: true },
  openBrowser:       { key: 'i', ctrl: true, shift: true },
  browserDevTools:   { key: 'F12', ctrl: true },
  browserConsole:    { key: 'j', ctrl: true, shift: true },
  find:              { key: 'f', ctrl: true },
  copyMode:          { key: '[', ctrl: true, alt: true },
  copy:              { key: 'c', ctrl: true, shift: true },
  paste:             { key: 'v', ctrl: true, shift: true },
  fontSizeIncrease:  { key: '=', ctrl: true },
  fontSizeDecrease:  { key: '-', ctrl: true },
  fontSizeReset:     { key: '0', ctrl: true },
  openSettings:      { key: ',', ctrl: true },
  commandPalette:    { key: 'p', ctrl: true, shift: true },
  openMarkdownPanel: { key: 'm', ctrl: true, shift: true },
  openDiffPanel:     { key: 'g', ctrl: true, shift: true },
  // The project Git view (#362). Ctrl+Alt+G was unbound; G beside the Diff
  // panel's Ctrl+Shift+G because they answer neighbouring questions. Alt-
  // modified, so isSafeToIntercept leaves bare Ctrl+G to the terminal.
  openGitPanel:      { key: 'g', ctrl: true, alt: true },
  // ─── issue #64 ──────────────────────────────────────────────────────────────
  // Defaults collision-checked against the bindings above. All use Shift/Alt or
  // function keys, so isSafeToIntercept() forwards bare-Ctrl combos to the
  // terminal unchanged (no SAFE_CTRL_KEYS edit needed).
  reopenClosedSurface:    { key: 't', ctrl: true, shift: true },
  findNext:               { key: 'F3' },
  findPrevious:           { key: 'F3', shift: true },
  resizePaneLeft:         { key: 'ArrowLeft', ctrl: true, shift: true },
  resizePaneRight:        { key: 'ArrowRight', ctrl: true, shift: true },
  resizePaneUp:           { key: 'ArrowUp', ctrl: true, shift: true },
  resizePaneDown:         { key: 'ArrowDown', ctrl: true, shift: true },
  broadcastInput:         { key: 'b', ctrl: true, alt: true },
  togglePinWorkspace:     { key: 'p', ctrl: true, alt: true },
  markWorkspaceRead:      { key: 'r', ctrl: true, alt: true },
  toggleShortcutCheatSheet: { key: 'F1' },
  // ─── issue #116 ─────────────────────────────────────────────────────────────
  // Ctrl+Shift+E was unbound. Shift-modified, so isSafeToIntercept lets it
  // through without touching SAFE_CTRL_KEYS; a no-op unless the focused pane's
  // active surface is markdown.
  toggleMarkdownSource:   { key: 'e', ctrl: true, shift: true },
  // ─── issue #175 ─────────────────────────────────────────────────────────────
  // Ctrl+Shift+R was unbound. Shift-modified like the #64 batch, so
  // isSafeToIntercept forwards bare Ctrl+R (reverse-search in every shell wmux
  // spawns) to the terminal untouched — which matters more here than usual,
  // since the users who need this binding are the ones already fighting their
  // shell.
  resetTerminal:          { key: 'r', ctrl: true, shift: true },
  clearTerminalBuffer:    { key: '' },
  // ─── file explorer panel ─────────────────────────────────────────────────
  // Ctrl+Shift+E is toggleMarkdownSource (#116), so the explorer takes X.
  // Shift-modified, so isSafeToIntercept needs no change and bare Ctrl+X still
  // reaches the terminal. Users wanting VS Code muscle memory can swap the two
  // in Settings → Keyboard, which is what #202/#203 landed for.
  toggleExplorer:    { key: 'x', ctrl: true, shift: true },
  // Unbound: dictation is opt-in (workspacePrefs.dictationEnabled), so a
  // default combo would be taken from terminal programs for a hidden feature.
  toggleDictation:   { key: '' },
  // Unbound, for dictation's reason: the lock exists only once a password is
  // set (#473), so a default combo would be taken from terminal programs for a
  // feature most people have not turned on. The palette lists it either way.
  lockApp:           { key: '' },
  // ─── Agent roster ───────────────────────────────────────────────────────────
  // Ctrl+Shift+B and Ctrl+Shift+A were both unbound. Shift-modified like every
  // batch above, so isSafeToIntercept keeps bare Ctrl+A (start-of-line in every
  // shell) and Ctrl+B (tmux prefix, for users running tmux inside a pane) going
  // to the terminal untouched.
  //
  // Bound by DEFAULT rather than shipped blank: the whole feature is "find the
  // stuck agent without hunting", and a keystroke the user must first discover
  // in Settings is one they will not have when they need it.
  jumpToBlocked:          { key: 'b', ctrl: true, shift: true },
  openAgentNavigator:     { key: 'a', ctrl: true, shift: true },
  // Ctrl+Shift+O was unbound (bare Ctrl+O already opens a folder).
  openHub:                { key: 'o', ctrl: true, shift: true },
  // ─── issue #207 ─────────────────────────────────────────────────────────────
  // Collision-checked against every binding above and against the two
  // number-row families in KeyboardPrefs: Ctrl+Shift+L, Ctrl+Shift+K and
  // Ctrl+Shift+End were all free. Ctrl+Shift+O was NOT — it is `openHub` — so
  // the outline took L (as in "list"), not O.
  //
  // Shift-modified like every batch above, which is what keeps the bare Ctrl
  // combos the terminal actually wants: Ctrl+L (clear screen in every shell
  // wmux spawns), Ctrl+K (kill-to-end-of-line in readline) and Ctrl+End
  // (scroll-to-bottom in xterm) all still reach the pane untouched, so
  // isSafeToIntercept needs no SAFE_CTRL_KEYS edit.
  //
  // Bound by default rather than left blank for the same reason as the agent
  // roster: these are "get back to what you asked for" gestures, wanted at the
  // moment you are already lost in output, which is the worst moment to go
  // discover a keystroke in Settings. The panel's hints read the LIVE binding
  // so a rebind stays honest.
  togglePromptOutline:    { key: 'l', ctrl: true, shift: true },
  togglePinnedPrompt:     { key: 'k', ctrl: true, shift: true },
  followOutput:           { key: 'End', ctrl: true, shift: true },
  refreshSurface:         { key: 'F5' },
};

// ─── Shortcut default promotions (#249) ──────────────────────────────────────
// Changing a value in DEFAULT_SHORTCUTS reaches almost nobody on its own:
// `setShortcut` persists the WHOLE merged table, so the first rebind of any
// one action puts every other action's then-default on disk too, and
// `{ ...DEFAULT_SHORTCUTS, ...stored }` lets that stale copy win forever. The
// same trap promptDefaultRev and the appearance revs exist for.
//
// The rev lives under its own key rather than inside `wmux-shortcuts`: that
// blob is a Record<ShortcutAction, ShortcutBinding>, and every consumer walks
// it with Object.values/entries expecting a binding in each slot — a number
// there would reach bindingsEqual on the keydown path.
//
// Unlike the prefs promotions, these are VALUE-GUARDED as well as rev-gated. A
// shortcut is the one pref where "the user never touched it" is observable per
// field: a slot still holding the exact old default is a slot nobody chose, and
// anything else is somebody's decision and is left alone.

/** Which generation of DEFAULT_SHORTCUTS a stored table has been reconciled against. */
export interface ShortcutDefaultsState {
  shortcutDefaultRev: number;
}

/**
 * 0 — every release through 2.13.x. No promotion has ever run.
 * 1 — #249: nextSurface/prevSurface Ctrl+Shift+] / [ → Ctrl+Tab / Ctrl+Shift+Tab.
 */
export const SHORTCUT_DEFAULT_REV = 1;

/** The pre-#249 surface-cycling defaults, which the rev-1 promotion replaces. */
export const PRE_249_SURFACE_CYCLE: Readonly<Partial<Record<ShortcutAction, ShortcutBinding>>> = {
  nextSurface: { key: ']', ctrl: true, shift: true },
  prevSurface: { key: '[', ctrl: true, shift: true },
};

/**
 * Move each action in `from` to its CURRENT default, in place — but only where
 * the slot still holds the old default, and only where no other action already
 * holds the new combo (a user who bound, say, nextWorkspace to Ctrl+Tab while
 * it worked outside terminals must not wake up with two actions on one key and
 * one of them dead).
 */
function promoteUnchosen(
  shortcuts: Record<ShortcutAction, ShortcutBinding>,
  from: Readonly<Partial<Record<ShortcutAction, ShortcutBinding>>>,
): void {
  for (const [action, old] of Object.entries(from) as [ShortcutAction, ShortcutBinding][]) {
    const held = shortcuts[action];
    if (!held || !bindingsEqual(held, old)) continue;
    const next = DEFAULT_SHORTCUTS[action];
    const taken = (Object.entries(shortcuts) as [ShortcutAction, ShortcutBinding | undefined][])
      .some(([other, b]) => other !== action && !!b && bindingsEqual(b, next));
    if (taken) continue;
    shortcuts[action] = { ...next };
  }
}

interface ShortcutPromotion {
  /** The rev this promotion brings a table up to. */
  current: number;
  apply: (shortcuts: Record<ShortcutAction, ShortcutBinding>) => void;
}

const SHORTCUT_PROMOTIONS: ReadonlyArray<ShortcutPromotion> = [
  { current: 1, apply: (s) => promoteUnchosen(s, PRE_249_SURFACE_CYCLE) },
];

/**
 * The stored shortcut table, merged over the defaults and brought up to
 * SHORTCUT_DEFAULT_REV.
 *
 * The rev is read off the RAW stored state, never a merged one — the same rule,
 * and the same bug to look for if a promotion seems to do nothing, as
 * loadPromptPrefs. It is written back the moment it is due, even when nothing
 * changed (a fresh install, a user who had rebound both actions): the rev has to
 * be on disk for this to stay ONE-time, or a user who deliberately sets
 * Ctrl+Shift+] back would be re-promoted on every launch.
 */
export function loadShortcuts(): Record<ShortcutAction, ShortcutBinding> {
  const stored = loadPersisted<Record<ShortcutAction, ShortcutBinding>>(STORAGE_KEYS.shortcuts);
  const merged: Record<ShortcutAction, ShortcutBinding> = { ...DEFAULT_SHORTCUTS, ...stored };

  const rev = loadPersisted<ShortcutDefaultsState>(STORAGE_KEYS.shortcutDefaults).shortcutDefaultRev ?? 0;
  const due = SHORTCUT_PROMOTIONS.filter((p) => rev < p.current);
  if (due.length === 0) return merged;

  const promoted = { ...merged };
  for (const p of due) p.apply(promoted);
  if (Object.keys(stored).length > 0) persist(STORAGE_KEYS.shortcuts, promoted);
  persist<ShortcutDefaultsState>(STORAGE_KEYS.shortcutDefaults, { shortcutDefaultRev: SHORTCUT_DEFAULT_REV });
  return promoted;
}

// ─── Sidebar settings ─────────────────────────────────────────────────────────

export interface SidebarPrefs {
  showGitBranch: boolean;
  showWorkingDir: boolean;
  showPR: boolean;
  showPorts: boolean;
  showNotificationMessage: boolean;
  hideAllDetails: boolean;
  activeTabIndicator: 'leftRail' | 'solidFill';
  backgroundOpacity: number; // 0–100
  /**
   * Sidebar text size as a percentage of the shipped sizes (#319), independent
   * of the terminal font. Applied as `--sidebar-text-scale`, which every
   * font-size in sidebar.css multiplies by. 100 is the shipped look.
   */
  textScale: number;
  /**
   * Let a long workspace title wrap to two lines before it is truncated (#342).
   * Off by default: one line is the shipped look, and the layout picker spec
   * keeps it. A new field, so stored prefs pick it up from the defaults.
   */
  wrapTitles: boolean;
  /**
   * Give the workspace title the row's full width: the state dot, the tool-call
   * odometer, the unread badge and the hover-only close button move to a line
   * above the title, so the title and the status text each get a full line.
   * Lets the sidebar be narrower. Off by default: the title line is the
   * shipped look.
   */
  fullWidthTitles: boolean;
}

export const SIDEBAR_TEXT_SCALE_MIN = 90;
export const SIDEBAR_TEXT_SCALE_MAX = 150;

/**
 * The scale factor to apply, from a stored percentage. The value comes from
 * localStorage, so anything that is not a finite number in range is clamped
 * or falls back to 1 rather than collapsing the sidebar's text.
 */
export function sidebarTextScale(percent: unknown): number {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return 1;
  const clamped = Math.min(SIDEBAR_TEXT_SCALE_MAX, Math.max(SIDEBAR_TEXT_SCALE_MIN, percent));
  return clamped / 100;
}

export const DEFAULT_SIDEBAR_PREFS: SidebarPrefs = {
  showGitBranch: true,
  showWorkingDir: true,
  showPR: true,
  showPorts: true,
  showNotificationMessage: true,
  hideAllDetails: false,
  activeTabIndicator: 'leftRail',
  backgroundOpacity: 100,
  textScale: 100,
  wrapTitles: false,
  fullWidthTitles: false,
};

// ─── Workspace settings ───────────────────────────────────────────────────────

export interface WorkspacePrefs {
  /** Location of the shared explorer; docked tabs store their own root. */
  explorerPosition: 'right' | 'sidebar';
  explorerSidebarRatio: number;
  newWorkspacePlacement: 'afterCurrent' | 'top' | 'end';
  autoReorderOnNotification: boolean;
  defaultShell: string;
  /**
   * Directory new terminals start in when nothing else has said where (issue
   * #205). A FALLBACK, never an override: a split inherits its parent's
   * directory, "Open in wmux" and `--cwd` name one outright, and a restored
   * session carries the one it was frozen at — all of those still win. This
   * only fills the hole that was previously filled by wherever wmux.exe itself
   * was launched from, which for a taskbar/Start-menu launch is
   * C:\Windows\system32.
   *
   * Stored exactly as typed. `~` and `%VAR%` are expanded at spawn time by
   * resolveSpawnCwd, so a path stays portable across machines instead of being
   * frozen to whatever the picker resolved on the day it was set.
   */
  defaultCwd: string;
  /** Show the welcome/tutorial screen on first launch (issue #22). */
  showWelcomeScreen: boolean;
  /**
   * Auto-open a diff tab in the bottom pane when an in-pane agent (Claude Code)
   * edits/writes files (issue #63). Some users find the tab popping up — and
   * stealing tab focus — disruptive and want it off entirely (issue #66), so this
   * is an opt-out. Defaults on to preserve the shipped behaviour.
   */
  autoOpenDiffTab: boolean;
  /**
   * Whether a workspace shows the file explorer (live +N/-N per file, the files
   * an agent is touching). On, EVERY workspace shows it, whatever an earlier
   * toggle stored; off, each workspace's remembered state applies. On by
   * default: it is what makes a pane of agents read like an IDE.
   */
  explorerOpenByDefault: boolean;
  /**
   * ChatGPT Web dictation (#438). Opt-in: off, the titlebar has no microphone
   * and wmux never loads chatgpt.com.
   */
  dictationEnabled: boolean;
  /**
   * Ask before closing a session (issue #90): an accidental × click or
   * Ctrl+Shift+W kills every PTY in the workspace, including agents that
   * haven't persisted their state yet. Opt-in — off by default so the
   * one-click flow stays untouched for users who never asked for a guard.
   * Programmatic closes (CLI/agents via the pipe) never prompt.
   */
  confirmWorkspaceClose: boolean;
  /**
   * Ask before the WINDOW closes (issue #227): the caption ×, Alt+F4 or the
   * closeWindow shortcut ends every PTY in the window, agents included, and
   * on a loaded machine the click is not even aimed. Opt-in like the one
   * above. Decided in MAIN (`close-guard.ts`), which reads this off
   * settings.json at close time — the renderer may be the unresponsive part.
   * Programmatic quits (update install, relaunch, Windows shutdown) and
   * `wmux close-window` never prompt.
   */
  confirmAppClose: boolean;
  /**
   * Close to tray (issue #442): the window's ×, Alt+F4 or the closeWindow
   * shortcut HIDES the last visible window behind a tray icon instead of
   * quitting, so every PTY and agent keeps running. Opt-in. Decided in MAIN
   * (`close-guard.ts`) off settings.json at close time, like the one above,
   * and wins over it: hiding ends nothing, so there is nothing to confirm.
   * Quit from the tray, updates, relaunches and Windows shutdown still quit.
   */
  closeToTray: boolean;
  /**
   * Read agent TUIs off the screen to infer blocked/working/idle for agents
   * that do not report state themselves (Codex, Gemini, Aider, …).
   *
   * On by default: it only ever fills a gap. Detection is ranked strictly below
   * declared state and can never override it, so a user whose agents all report
   * is unaffected — their panes are skipped without being scanned at all.
   *
   * The escape hatch matters anyway. This reads the terminal buffer several
   * times a second, and a user who does not want their screen contents pattern
   * matched — however locally — should be able to say so in one click.
   */
  detectAgentScreens: boolean;
  /**
   * Which `savedLayouts` entry (by id) new workspaces start with — Ctrl+N, the
   * sidebar "+" button, CLI `wmux new-workspace`, "Open folder as workspace",
   * and the first-launch/empty-session workspace all read this. `null` (the
   * default) means each entry point falls back to its OWN pre-existing
   * baseline, unchanged from before saved layouts existed: a single plain pane
   * for Ctrl+N/CLI/"Open folder", or wmux's classic 3-pane layout for the
   * sidebar "+" button and first launch. Dangling ids (the saved layout was
   * deleted) are treated the same as `null` by the one place that resolves
   * this (`resolveDefaultSplitTree` in workspace-slice.ts).
   */
  defaultLayoutId: string | null;
  /**
   * Re-launch each restored terminal's Claude Code session with
   * `claude --resume <id>` on workspace restore (issue #186).
   *
   * Opt-in, and the default must stay `false`: README has always promised that
   * wmux does not restore live process state, and flipping this on for everyone
   * would have every restored pane start an agent at once on the next launch —
   * a startup that spends real tokens without being asked. A pane only resumes
   * if it was running Claude when the session was saved AND the transcript is
   * still on disk.
   */
  restoreClaudeSessions: boolean;
  /**
   * Opt-in: a restored session starts only its active workspace; the others stay
   * asleep until they are selected (#504).
   */
  restoreAsleep: boolean;
  /** Opt-in capture and restoration of each tab's exact Codex conversation. */
  restoreCodexSessions: boolean;
  /**
   * Opt-in: reopen each tab's OpenCode session with `opencode -s <id>` (#290).
   * Off by default for the same reason as Claude — every such pane starts an
   * agent at once.
   */
  restoreOpencodeSessions: boolean;
  /**
   * Opt-in: reopen each tab's Antigravity CLI conversation with
   * `agy --conversation <id>`. Off by default, like the others.
   */
  restoreAgySessions: boolean;
  restoreQwenSessions: boolean;
  /**
   * Opt-in: reopen each tab's omp session with `omp --resume <path>`.
   * Off by default — every such pane starts an agent at once.
   */
  restoreOmpSessions: boolean;
  /**
   * Opt-in: reopen each tab's pi session file with `pi --session <path>`
   * (#382). Off by default, like the others.
   */
  restorePiSessions: boolean;
  /**
   * How many terminal panes a new workspace opens with, and how they sit
   * (issue #212).
   *
   * These exist because the answer used to be hard-coded in two places that
   * disagreed: the sidebar `+` built a three-pane T, `wmux new-workspace` built
   * one pane, and nothing in Settings or config.toml could change either. A
   * user who wanted a different arrangement rebuilt it by hand every time.
   *
   * Ranked BELOW `defaultLayoutId`, not beside it: a saved layout carries each
   * pane's shell, cwd and startup commands, so it is a strictly richer answer
   * to the same question. These two only decide what a workspace looks like
   * when no layout is marked default — which is every install by default.
   *
   * `3` / `grid` is the T that has always shipped, so nobody's sidebar `+`
   * changes. `wmux new-workspace` does change, from one pane to three, which is
   * the consistency #212 asked for; `--panes 1` restores the old CLI behaviour
   * for a script that depends on it.
   */
  newWorkspacePanes: number;
  newWorkspaceLayout: WorkspaceLayout;
  /**
   * How often the live layout is snapshotted as a named session, in minutes;
   * `0` switches it off (issue #238).
   *
   * `session.json` is rewritten in place every 30 seconds, so it only ever
   * holds the current state — right for restore-on-launch, useless after a
   * mistake. The reporter lost 28 browser panes to a cleanup script and got
   * most of them back only because an OLDER file happened to survive.
   *
   * Read in MAIN, off settings.json, at save time (`index.ts`), which is why
   * it is a number of minutes rather than a computed interval: main must be
   * able to make sense of whatever is in the file, including a hand-edited one.
   * Snapshots go into a three-slot ring of `Auto-save …` sessions, and only a
   * layout that actually CHANGED spends a slot.
   */
  sessionSnapshotMinutes: number;
}

export const DEFAULT_WORKSPACE_PREFS: WorkspacePrefs = {
  explorerPosition: 'right',
  explorerSidebarRatio: 0.45,
  newWorkspacePlacement: 'afterCurrent',
  autoReorderOnNotification: false,
  defaultShell: '',
  defaultCwd: '',
  showWelcomeScreen: true,
  autoOpenDiffTab: true,
  explorerOpenByDefault: true,
  dictationEnabled: false,
  confirmWorkspaceClose: false,
  confirmAppClose: false,
  closeToTray: false,
  defaultLayoutId: null,
  restoreClaudeSessions: false,
  restoreAsleep: false,
  restoreCodexSessions: false,
  restoreOpencodeSessions: false,
  restoreAgySessions: false,
  restoreQwenSessions: false,
  restoreOmpSessions: false,
  restorePiSessions: false,
  detectAgentScreens: true,
  newWorkspacePanes: 3,
  newWorkspaceLayout: 'grid',
  // On by default, unlike the two confirmation guards above: those change what
  // a click does, and this only writes a file the user never has to look at.
  sessionSnapshotMinutes: 5,
};

// ─── Terminal settings ────────────────────────────────────────────────────────

/**
 * A user-defined color scheme. Partial: only specified fields override the
 * base theme (so users can tweak just `background` + `foreground` if they want).
 * Mirrors the shape requested in issue #4.
 */
export interface UserColorScheme {
  background?: string;
  foreground?: string;
  cursor?: string;
  cursorText?: string;
  selectionBackground?: string;
  selectionForeground?: string;
  palette?: string[]; // up to 16 ANSI entries
}

export interface TerminalPrefs {
  fontFamily: string;
  fontSize: number;
  /** Global default color scheme name (bundled theme or userColorSchemes key). */
  theme: string;
  cursorStyle: 'block' | 'underline' | 'bar';
  cursorBlink: boolean;
  scrollbackLines: number;
  /**
   * Label a terminal tab with the OSC 0/2 window title its program set, when
   * the tab has no name of its own (issue #221).
   *
   * On by default, as in Windows Terminal: with six panes open in one repo,
   * every tab otherwise reads the same, and Claude Code has been announcing its
   * conversation title as OSC 2 all along. Off returns every tab to the cwd
   * basename — worth having for a shell whose profile sets the title to the
   * full path, which Git for Windows does.
   *
   * A NEW pref field, so it needs no `promptDefaultRev`-style promotion: prefs
   * persist as whole blocks and `{...DEFAULTS, ...stored}` fills an absent key
   * in. Only CHANGING this default later would reach nobody.
   */
  oscTitleTabs: boolean;
  /**
   * Name a workspace after the window title its terminal's program sets, while
   * the workspace still has a name wmux picked (`titleIsDefault`). A name the
   * user or a caller chose is never replaced. Its own switch rather than
   * `oscTitleTabs`, so the tabs can follow the title while the sidebar keeps
   * the names it had. New field, so no promotion needed (see oscTitleTabs).
   */
  oscTitleWorkspaces: boolean;
  /**
   * SGR wheel reports sent per cell of finger travel when a touch pan is
   * forwarded to a mouse-tracking app (issue #267). 1 is one report per cell,
   * which tracks the finger only where the app moves one row per report;
   * opencode moves `scroll_speed` (3) rows, so 0.33 there. Scrollback, the
   * arrow-key branch, the mouse wheel and the fling are not affected.
   */
  touchPanGain: number;
  /**
   * What a bell does in a pane the user can see (#335): flash the pane, play a
   * soft local beep, or nothing. Off-screen bells are not affected — they
   * follow `notificationPrefs.bellNotify`. See utils/terminal-bell.ts.
   */
  bellStyle: BellStyle;
  /**
   * Right-click inside a terminal (#336): copy the selection or paste, as in
   * Windows Terminal (`copyPaste`), always paste, or nothing. An app with
   * mouse tracking on gets the click unless Shift is held. See
   * utils/terminal-right-click.ts.
   */
  rightClick: RightClickMode;
  /**
   * Copy a terminal selection to the clipboard when the mouse is released
   * (#487), as Windows Terminal's `copyOnSelect` and PuTTY do: drag, double-
   * click (word) and triple-click (line). The selection stays highlighted. In
   * an app with mouse tracking on, only a Shift selection is copied, the rule
   * `rightClick` uses. Off by default. See utils/terminal-copy-on-select.ts.
   */
  copyOnSelect: boolean;
  /**
   * Ctrl+wheel and a touchpad pinch zoom the pane under the pointer, and
   * Ctrl+Shift+wheel the whole window (#420). Off leaves the wheel to the
   * terminal and zooms nothing (#493): a pinch on a laptop touchpad arrives as
   * Ctrl+wheel and zoomed things nobody meant to. The keyboard shortcuts keep
   * working either way.
   */
  wheelZoom: boolean;
  /** User-defined color schemes, addressable by name in per-pane overrides. */
  userColorSchemes: Record<string, UserColorScheme>;
}

export const DEFAULT_TERMINAL_PREFS: TerminalPrefs = {
  fontFamily: 'Consolas, Menlo, Monaco, monospace',
  fontSize: 13,
  theme: 'Monokai',
  cursorStyle: 'block',
  cursorBlink: true,
  scrollbackLines: 5000,
  oscTitleTabs: true,
  oscTitleWorkspaces: true,
  touchPanGain: 1,
  bellStyle: 'visual',
  rightClick: 'copyPaste',
  copyOnSelect: false,
  wheelZoom: true,
  userColorSchemes: {},
};

// ─── Notification settings ────────────────────────────────────────────────────

export interface NotificationPrefs {
  toast: boolean;
  taskbarFlash: boolean;
  paneRing: boolean;
  paneFlashAnimation: boolean;
  sound: 'default' | 'chime' | 'ping' | 'marimba' | 'pop' | 'custom' | 'none';
  customSoundExtension: string | null;
  customSoundName: string | null;
  /** Notify when an in-pane agent (Claude Code) needs input/permission (issue #53). */
  agentInputNotify: boolean;
  /** Notify when an in-pane agent (Claude Code) finishes its turn / Stop hook (issue #53). */
  agentStopNotify: boolean;
  /**
   * A bell in a pane the user cannot see — background tab, inactive
   * workspace, unfocused window — raises a notification (the #53 fallback).
   * On-screen bells never do; see `terminalPrefs.bellStyle`.
   */
  bellNotify: boolean;
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  toast: true,
  taskbarFlash: true,
  paneRing: true,
  paneFlashAnimation: true,
  sound: 'default',
  customSoundExtension: null,
  customSoundName: null,
  agentInputNotify: true,
  agentStopNotify: true,
  bellNotify: true,
};

// ─── Browser settings ─────────────────────────────────────────────────────────

export interface BrowserPrefs {
  searchEngine: 'google' | 'duckduckgo' | 'bing' | 'brave';
  devToolsIcon: 'default' | 'compact' | 'hidden';
  /** Initial visibility for a workspace without a saved browser-panel state. */
  openOnStartup: boolean;
  /**
   * Send clicked terminal/markdown links to the system default browser instead
   * of the wmux panel (issue #201). Ctrl/Cmd+click inverts whichever way this
   * is set, so the other destination is always one modifier away.
   *
   * Default false — the panel is what wmux is for, and flipping the default
   * would change behaviour for everyone on upgrade.
   */
  openLinksExternally: boolean;
  /**
   * The page a workspace's browser panel opens on when the workspace has not
   * been anywhere yet (issue #212). Distinct from `searchEngine`, which decides
   * where a TYPED non-URL goes; this is the start page.
   *
   * Empty means "wmux's own" — the repo page BrowserPane already falls back to.
   * That fallback existed all along and a restored workspace never reached it:
   * the panel is handed `workspace.browserUrl`, the save path writes `|| ''`
   * for a workspace whose browser was never opened, and `''` is not `undefined`
   * so a default parameter does not fire on it. So a NEW workspace showed the
   * repo page and a RESTORED one showed a blank panel, which is the "the
   * browser panel opens blank" half of #212 — a bug wearing a feature request's
   * clothes.
   */
  defaultUrl: string;
  /**
   * Automatically navigate the workspace's browser panel to a dev server the
   * moment one is detected on a known port (Vite 5173, Next 3000, …).
   *
   * Default TRUE, and not for the reason the shape of the pref suggests. A
   * panel navigating on its own with no click does read as the app acting
   * behind the user's back — but this behaviour PREDATES the pref, so the
   * default is not picking a policy for a new feature, it is picking whether
   * to REVOKE one every existing install already has. Same argument as
   * `openLinksExternally` above. Prefs persist as whole blocks and a NEW
   * field is filled from DEFAULTS (`{...DEFAULTS, ...stored}`), which is what
   * makes this free mechanically and expensive socially: defaulting false
   * switches it off for everyone on upgrade, silently, with no note attached
   * — which is how a pref meant to give people a choice ends up taking one
   * away. Turn it off here or via `~/.wmux/config.toml` `[browser]
   * auto-open`. Detected ports are tracked and shown either way; this governs
   * only the unprompted navigation.
   */
  autoOpenDevServer: boolean;
  /**
   * Unmount a browser surface's webview once it has been hidden this many
   * minutes (another workspace, a background tab), giving its page process
   * back; it reloads from the remembered URL and history when shown again.
   * 0 = off, the default: a hibernated surface cannot be driven by
   * `wmux browser` until it is shown. See utils/browser-hibernation.ts.
   */
  hibernateHiddenAfterMinutes: number;
}

export const DEFAULT_BROWSER_PREFS: BrowserPrefs = {
  searchEngine: 'google',
  devToolsIcon: 'default',
  openOnStartup: true,
  openLinksExternally: false,
  defaultUrl: '',
  autoOpenDevServer: true,
  hibernateHiddenAfterMinutes: 0,
};

// ─── Prompt settings (issue #207) ─────────────────────────────────────────────

/**
 * "Pin and highlight the original prompt in a pane" — four features, one
 * per-surface prompt log behind them, and therefore one preference block.
 *
 * They are separate toggles rather than one switch because they cost different
 * things. Highlighting and the outline are free until you look at them; the
 * sticky header permanently eats rows off a pane, and anchoring changes where
 * the viewport sits while output is still arriving — which is exactly the
 * behaviour a user who did NOT ask for it would call a scrolling bug. Hence the
 * defaults below: everything on except `pin`.
 *
 * `enabled` is the master switch and the one that matters for cost: with it off
 * nothing subscribes to the prompt log at all, so a user who wants none of this
 * pays nothing for it.
 */
export interface PromptPrefs {
  /** Master switch. With this off, none of the four consumers run. */
  enabled: boolean;
  /** Tint the rows the user's own prompt occupies, so it stands out of the scrollback. */
  highlight: boolean;
  /** '#rrggbb'. Fed to an `<input type="color">`, which emits nothing else. */
  highlightColor: string;
  /** Also mark each prompt on the scrollbar's overview ruler. */
  ruler: boolean;
  /** Keep the last prompt visible as a sticky header above the pane. */
  pin: boolean;
  /**
   * How many rows of prompt text the sticky header shows. Clamped to 1..5 in
   * `setPromptPrefs` — settings.json is hand-editable and a header taller than
   * the pane is not a preference, it is a broken pane.
   */
  pinLines: number;
  /** Hold the view at the start of an answer instead of following the output. */
  anchor: boolean;
  /**
   * Which prompts anchoring applies to.
   *
   * `'agent'` — only prompts an in-pane agent reported. `'all'` — shell command
   * lines as well.
   *
   * This one exists because the two cases are not the same request, even though
   * they share a mechanism. Issue #207 asks for anchoring so the START OF AN
   * AGENT'S ANSWER can be read while the agent is still writing; a terminal that
   * follows its output is not a problem there, it is the problem. A SHELL that
   * follows its output is not a problem at all — it is what every terminal has
   * done for forty years, and silently stopping `npm run build` from streaming
   * reads as a freeze, not as a feature.
   *
   * So the default is the narrow one. Anyone who wants it everywhere says so.
   */
  anchorScope: 'agent' | 'all';
  /**
   * Whether the prompt outline is AVAILABLE. It is inert until opened, so this
   * gates the shortcut and the command, not a always-on panel.
   */
  outline: boolean;
  outlineSide: 'right' | 'left';
  /**
   * What the outline command opens.
   *
   * `'overlay'` — the docked panel that floats over the terminal it lists.
   * `'pane'`    — a `prompts` SURFACE beside it, which splits and resizes like
   *               any other pane and takes no rows off the terminal.
   *
   * One preference rather than two commands because they are two answers to the
   * same request, and a user wants one of them habitually — an overlay for a
   * glance, a panel to keep open. Both remain reachable regardless: the tab
   * bar's + menu and `wmux new-surface --type prompts` always make a pane.
   *
   * `outlineSide` only means anything to the overlay; a pane is placed by the
   * split tree, which the user already controls.
   */
  outlineMode: 'overlay' | 'pane';
  /** Which generation of these defaults this blob has been reconciled against. */
  promptDefaultRev: number;
}

/**
 * Bumped whenever we change what a user who never opened this panel gets.
 *
 * The mechanism exists from day one rather than being retrofitted, because
 * retrofitting it does not work: `setPromptPrefs` persists the WHOLE merged
 * object, so the moment a user flips any one of these toggles every other field
 * is on disk too, and `{ ...DEFAULTS, ...stored }` lets the stored value win
 * forever. A later default change would then reach only users who had never
 * touched the panel at all — which is to say, almost nobody who cares. Starting
 * the counter at 0 costs nothing and means the first real default change is a
 * bump plus an entry in PROMPT_PROMOTIONS instead of a migration written under
 * pressure. Adding a NEW field needs neither: `{ ...DEFAULTS, ...stored }` fills
 * it in. Only changing an existing default needs the rev.
 *
 * 0 — 2.4.0, as shipped. No promotion has ever run.
 */
export const PROMPT_DEFAULT_REV = 0;

export const DEFAULT_PROMPT_PREFS: PromptPrefs = {
  enabled: true,
  highlight: true,
  // A wmux blue, but deliberately NOT the accent (#0091ff / --ui-accent), for
  // two reasons that happen to agree.
  //
  // Design: the accent already means "focused" in this app — the pane ring, the
  // active tab, the active workspace rail. A prompt highlight means "this is
  // what you asked", which is a different claim, and painting the two the same
  // colour makes a scrolled-back prompt read as the focused pane.
  //
  // Mechanical: tests/unit/accent-token.test.ts pins the accent literal to
  // theme-vars.css alone. It exists because the accent once lived in 53
  // hardcoded copies and the light palette shipped a 2.6:1 contrast bug as a
  // result. This value cannot come from the token either — it is fed to an
  // `<input type="color">` and handed to xterm's overview ruler, neither of
  // which accepts `var(...)` — so a literal it is, and it must be its own.
  //
  // Not a terminal-palette colour either: the highlight has to read as chrome
  // the terminal did not print, on every bundled colour scheme.
  highlightColor: '#6ea8ff',
  ruler: true,
  // The only one off by default — see the block comment on PromptPrefs.
  pin: false,
  pinLines: 2,
  anchor: true,
  // Agent prompts only — the narrow reading of issue #207, and the one that
  // leaves every existing shell behaving exactly as it always has.
  anchorScope: 'agent',
  outline: true,
  outlineSide: 'right',
  // The overlay is what 2.4.0 shipped and what the shortcut has always done, so
  // it stays the default: a preference that silently changes what an existing
  // key does is a bug report, not a feature.
  outlineMode: 'overlay',
  promptDefaultRev: PROMPT_DEFAULT_REV,
};

/**
 * One entry per default we have changed under existing users, exactly as
 * APPEARANCE_PROMOTIONS above. Empty today because no default has changed since
 * 2.4.0 shipped.
 *
 * Add to it when — and only when — you change a value in DEFAULT_PROMPT_PREFS
 * and want the change to reach users who already have a `wmux-prompt-prefs`
 * blob on disk. An entry bumps PROMPT_DEFAULT_REV, sets the field AND stamps
 * the new rev in the same closure, so "promoted the value but forgot the rev"
 * — which re-promotes on every launch, overriding the user's own choice
 * forever — cannot be written.
 */
interface PromptPromotion {
  rev: 'promptDefaultRev';
  current: number;
  apply: (prefs: PromptPrefs) => void;
}

const PROMPT_PROMOTIONS: ReadonlyArray<PromptPromotion> = [];

/**
 * Which promotions a stored blob has not seen yet.
 *
 * Takes the list as an argument rather than closing over PROMPT_PROMOTIONS so
 * the rule itself can be exercised with a non-empty list — the list ships empty,
 * and a predicate that has never once run on real input is a migration nobody
 * can trust the first time it matters.
 *
 * `stored` is the RAW blob, never the merged one: the defaults carry the
 * current rev, so merging first makes every legacy blob look already-migrated
 * and no promotion ever fires. That is the bug to look for if a migration seems
 * to do nothing.
 */
function duePromptPromotions(
  stored: Partial<PromptPrefs>,
  promotions: ReadonlyArray<PromptPromotion>,
): PromptPromotion[] {
  return promotions.filter((p) => (stored[p.rev] ?? 0) < p.current);
}

export function loadPromptPrefs(): PromptPrefs {
  const stored = loadPersisted<PromptPrefs>(STORAGE_KEYS.promptPrefs);
  // Clamped on load as well as on write, for the same reason keyboardPrefs is
  // reconciled on load: settings.json is hand-editable, and a `pinLines: 400`
  // would bury the pane under its own header long before anyone reached
  // Settings to correct it.
  const merged = { ...DEFAULT_PROMPT_PREFS, ...stored, pinLines: clampPinLines(stored.pinLines ?? DEFAULT_PROMPT_PREFS.pinLines) };

  const due = duePromptPromotions(stored, PROMPT_PROMOTIONS);
  if (due.length === 0) return merged;

  const promoted: PromptPrefs = { ...merged };
  for (const p of due) p.apply(promoted);
  // Written back now rather than at the next settings edit: the rev has to be
  // on disk for this to stay a ONE-time promotion. Without the write, a user
  // who switches the field back and never opens Settings again is re-promoted
  // on every launch — worse than never changing the default.
  persist(STORAGE_KEYS.promptPrefs, promoted);
  return promoted;
}

/**
 * The sticky header's height, kept sane. `Number()` on an emptied number input
 * yields NaN and a hand-edited settings.json can hold anything at all, so the
 * non-finite case falls back to the default rather than propagating.
 */
function clampPinLines(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_PROMPT_PREFS.pinLines;
  return Math.min(5, Math.max(1, Math.round(value)));
}

// ─── Keyboard settings (issue #202) ───────────────────────────────────────────

/**
 * The two numeric-index shortcut families, which are NOT `ShortcutAction`s.
 *
 * `Ctrl+1…9` and `Ctrl+Alt+1…9` were hardcoded listeners because nine
 * remappable entries apiece would have put eighteen rows in Settings. Modelling
 * them as one modifier choice per family keeps that to two rows while still
 * covering every request in the issue: rebind either family, swap the two, or
 * switch either one off so the digits reach the terminal untouched.
 *
 * The invariant — the two families never hold the same combo — is enforced in
 * `setKeyboardPrefs` via `reconcileIndexModifiers`, not by the UI, so the CLI
 * or a hand-edited settings.json can't produce a binding with two owners.
 */
export interface KeyboardPrefs {
  /** Modifiers that make the digit row select a workspace by index. */
  workspaceIndexModifiers: IndexModifiers;
  /** Modifiers that make the digit row select a tab in the focused pane. */
  surfaceIndexModifiers: IndexModifiers;
}

export const DEFAULT_KEYBOARD_PREFS: KeyboardPrefs = {
  // Both defaults reproduce the pre-1.14.0 hardcoded listeners exactly — this
  // issue asked for the ability to change them, not for different ones.
  workspaceIndexModifiers: 'ctrl',
  surfaceIndexModifiers: 'ctrl-alt',
};

/** Merge stored keyboard prefs over the defaults, then enforce the invariant. */
export function loadKeyboardPrefs(): KeyboardPrefs {
  const stored = loadPersisted<KeyboardPrefs>(STORAGE_KEYS.keyboardPrefs);
  const merged: KeyboardPrefs = {
    workspaceIndexModifiers: coerceIndexModifiers(stored.workspaceIndexModifiers, DEFAULT_KEYBOARD_PREFS.workspaceIndexModifiers),
    surfaceIndexModifiers: coerceIndexModifiers(stored.surfaceIndexModifiers, DEFAULT_KEYBOARD_PREFS.surfaceIndexModifiers),
  };
  return applyIndexModifiers(merged, {});
}

/**
 * Keep an unknown stored value from reaching the Settings dropdown, which would
 * render blank and silently rewrite the pref on the next unrelated change.
 * settings.json is hand-editable, so this is a real input, not a formality.
 */
function coerceIndexModifiers(value: unknown, fallback: IndexModifiers): IndexModifiers {
  return INDEX_MODIFIER_CHOICES.includes(value as IndexModifiers) ? (value as IndexModifiers) : fallback;
}

/**
 * The one place a `KeyboardPrefs` value is produced. Translates between the
 * pref field names and the family names `reconcileIndexModifiers` speaks, so
 * the collision rule itself stays a pure, testable function.
 *
 * Exported for the unit suite: it is the chokepoint both the load path and
 * setKeyboardPrefs funnel through, so it is where the "no unknown value ever
 * reaches the store" invariant is worth pinning directly.
 */
export function applyIndexModifiers(base: KeyboardPrefs, patch: Partial<KeyboardPrefs>): KeyboardPrefs {
  // Coerce HERE, not only in loadKeyboardPrefs. setKeyboardPrefs hands this a
  // caller-supplied patch (the CLI, a settings import) that nothing validates,
  // so an unknown string used to land in the store verbatim. That made
  // MODIFIER_TRIPLE[mods] undefined, and reading .ctrl off it threw on EVERY
  // keydown through matchIndexShortcut -> handleIndexKey, taking the renderer
  // down via the root ErrorBoundary. Guarding the two readers stops the crash;
  // guarding here stops the bad value existing at all.
  //
  // `base` is coerced too, so a store already holding a bad value heals itself
  // on the next write instead of staying poisoned for the life of the session.
  const safeBase = {
    workspace: coerceIndexModifiers(base.workspaceIndexModifiers, DEFAULT_KEYBOARD_PREFS.workspaceIndexModifiers),
    surface: coerceIndexModifiers(base.surfaceIndexModifiers, DEFAULT_KEYBOARD_PREFS.surfaceIndexModifiers),
  };
  // `undefined` must survive as "the caller did not set this field" — that is
  // exactly what reconcileIndexModifiers keys its swap rule on — so only a
  // value that is actually present gets coerced.
  const coercePatch = (v: IndexModifiers | undefined, fallback: IndexModifiers): IndexModifiers | undefined =>
    v === undefined ? undefined : coerceIndexModifiers(v, fallback);

  const next = reconcileIndexModifiers(safeBase, {
    workspace: coercePatch(patch.workspaceIndexModifiers, safeBase.workspace),
    surface: coercePatch(patch.surfaceIndexModifiers, safeBase.surface),
  });
  return { workspaceIndexModifiers: next.workspace, surfaceIndexModifiers: next.surface };
}

// ─── Appearance settings (issue #67) ──────────────────────────────────────────

/**
 * App UI theme, independent of terminal pane color schemes. 'system' follows
 * the Windows light/dark setting (nativeTheme, pushed live on change).
 */
export interface AppearancePrefs {
  uiTheme: 'system' | 'dark' | 'light';
  /**
   * Custom background parallel to theming (issue #89, Wave-style `bg`).
   * Any CSS `background` shorthand: gradients, colors, url(...) images.
   * Rendered as a layer behind the terminal area; terminal color-scheme
   * backgrounds get `terminalBgOpacity` alpha so it shows through.
   */
  customBackgroundEnabled: boolean;
  customBackground: string;
  /** 15–100 (%), floored by MIN_TERMINAL_OPACITY_PCT on read. How opaque the terminal theme background stays over whatever is behind it. */
  terminalBgOpacity: number;
  /**
   * Real window transparency (issue: terminal opacity). Where `customBackground`
   * paints a layer INSIDE the window, this makes the window itself translucent
   * so the actual desktop shows through the terminal, blurred by a Windows 11
   * backdrop material.
   *
   * The two are independent and compose: with both on, the custom background
   * layer sits over the blurred desktop. Either one alone is enough to put
   * `terminalBgOpacity` into effect — see `bgAlpha` in useTerminal.ts.
   *
   * Plain alpha ('clear') works on any DWM-composited Windows; the blur
   * materials need Windows 11 (build 22000+), where the DWM API behind
   * `setBackgroundMaterial` exists.
   */
  windowTransparency: boolean;
  /**
   * How the desktop comes through.
   *
   * 'clear' is plain per-pixel alpha — what you can read a browser through, and
   * what Windows Terminal's `opacity` does with `useAcrylic` off. 'acrylic' and
   * 'mica' are Win11 backdrops, which BLUR what is behind them by definition,
   * so neither can ever produce that. 'clear' is the default for exactly that
   * reason: it is what people mean by a transparent terminal.
   */
  windowMaterial: 'clear' | 'acrylic' | 'mica';
  /**
   * 0–60 (%): how much black is laid over unfocused panes. 0 turns dimming
   * off; clamped on read by `inactivePaneDimAlpha`. Focus mode ignores it and
   * keeps its own, stronger dim.
   */
  inactivePaneDim: number;
  /**
   * 0–100 (%): how much accent is mixed into the focused pane's border (#471).
   * 0 draws it like an unfocused pane's; clamped on read by `focusedPaneBorderPct`.
   */
  focusedPaneBorder: number;
  /**
   * Sidebar presentation mode. 'classic' is the stock list; 'trace' is the
   * opt-in live view that renders each Claude session as a tap on a copper bus,
   * with motion driven by real hook traffic.
   *
   * A separate axis from `uiTheme` on purpose — TRACE composes with both dark
   * and light rather than being a third theme.
   */
  uiMode: 'classic' | 'trace';
  /**
   * Which generation of the `uiMode` default this blob has been reconciled
   * against — see UI_MODE_DEFAULT_REV.
   */
  uiModeDefaultRev: number;
  /**
   * The agent office. On by default since 2.3.0 — it shipped in 2.2.0 as a
   * quiet easter egg (no titlebar button, inert shortcut until the toggle was
   * found) and is now surfaced for everyone. Turning it off restores exactly
   * that quiet state, so the toggle is still the whole feature flag: titlebar
   * button, Ctrl+Shift+O, command palette entry and cheat-sheet row all read it.
   */
  hubEnabled: boolean;
  /**
   * Which generation of the `hubEnabled` default this blob has been reconciled
   * against — see HUB_DEFAULT_REV.
   */
  hubDefaultRev: number;
  /**
   * Soft-wrap long lines in diffs (#450). Shared by the Diff tab and the Git
   * view, which render through the same `DiffHunks`, so the toggle in either
   * one flips both.
   */
  diffWrap: boolean;
}

/**
 * Bumped whenever we change what `uiMode` a user lands on without choosing.
 *
 * A plain default change would not have reached anybody: `setAppearancePrefs`
 * persists the WHOLE merged object, so every user who had ever touched a theme,
 * a background or the opacity slider already had `uiMode: 'classic'` on disk,
 * and `{ ...DEFAULTS, ...loadPersisted() }` lets the stored value win. This rev
 * is what makes the change land — a blob carrying an older rev is promoted
 * exactly once, and the promotion stamps the current rev so a user who then
 * picks classic back keeps it forever.
 *
 * 1 — 1.5.0, TRACE becomes the default sidebar for everyone.
 */
export const UI_MODE_DEFAULT_REV = 1;

/**
 * Same mechanism as UI_MODE_DEFAULT_REV, for `hubEnabled` — and deliberately a
 * SEPARATE counter rather than a bump of that one.
 *
 * They share a persisted block but not a decision. Bumping the uiMode rev to
 * promote the office would re-promote `uiMode` at the same time, dragging back
 * to TRACE every user who deliberately picked classic after 1.5.0 — the exact
 * thing `loadAppearancePrefs` promises not to do. One rev per migrated default
 * keeps each promotion independent and each post-promotion choice sticky.
 *
 * 1 — 2.3.0, the agent office is on for everyone. Note this cannot tell "found
 * the 2.2.0 toggle and switched it off" from "never touched it": both are
 * `hubEnabled: false` on disk. The egg was only discoverable for one release,
 * so the promotion is accepted as overriding that small set once; anyone who
 * turns it off after the promotion keeps it off.
 */
export const HUB_DEFAULT_REV = 1;

export const DEFAULT_APPEARANCE_PREFS: AppearancePrefs = {
  // Defaults to 'dark' rather than 'system' — wmux shipped dark-only up to
  // 0.14.0, so existing users' chrome must not change color on first launch
  // after upgrading. New users can switch to 'system'/'light' in Settings.
  uiTheme: 'dark',
  customBackgroundEnabled: false,
  customBackground: '',
  terminalBgOpacity: 88,
  windowTransparency: false,
  windowMaterial: 'clear',
  inactivePaneDim: DEFAULT_INACTIVE_PANE_DIM_PCT,
  focusedPaneBorder: DEFAULT_FOCUSED_PANE_BORDER_PCT,
  uiMode: 'trace',
  uiModeDefaultRev: UI_MODE_DEFAULT_REV,
  hubEnabled: true,
  hubDefaultRev: HUB_DEFAULT_REV,
  diffWrap: false,
};

/**
 * appearancePrefs needs a loader of its own because it is the block whose
 * defaults have been changed under existing users (TRACE in 1.5.0, the agent
 * office in 2.3.0).
 *
 * Every rev is read off the RAW stored blob, deliberately not off the merged
 * one: the defaults carry the current revs, so merging first would make every
 * legacy blob look already-migrated and no promotion would ever fire. This is
 * the bug to look for if a migration seems to do nothing.
 *
 * Promotions are INDEPENDENT — one rev per migrated field, each evaluated and
 * stamped on its own. A user can be due the office promotion while their uiMode
 * choice is already settled, and promoting the one must not disturb the other.
 */
const APPEARANCE_PROMOTIONS: ReadonlyArray<{
  rev: 'uiModeDefaultRev' | 'hubDefaultRev';
  current: number;
  /**
   * Applied in place on the merged blob. The field and its rev are stamped
   * together here on purpose: keeping them in one typed closure makes
   * "promoted the value but forgot the rev" — which re-promotes on every launch
   * forever — unrepresentable rather than merely discouraged.
   */
  apply: (prefs: AppearancePrefs) => void;
}> = [
  {
    rev: 'uiModeDefaultRev',
    current: UI_MODE_DEFAULT_REV,
    apply: (prefs) => {
      prefs.uiMode = DEFAULT_APPEARANCE_PREFS.uiMode;
      prefs.uiModeDefaultRev = UI_MODE_DEFAULT_REV;
    },
  },
  {
    rev: 'hubDefaultRev',
    current: HUB_DEFAULT_REV,
    apply: (prefs) => {
      prefs.hubEnabled = DEFAULT_APPEARANCE_PREFS.hubEnabled;
      prefs.hubDefaultRev = HUB_DEFAULT_REV;
    },
  },
];

export function loadAppearancePrefs(): AppearancePrefs {
  const stored = loadPersisted<AppearancePrefs>(STORAGE_KEYS.appearancePrefs);
  const merged = { ...DEFAULT_APPEARANCE_PREFS, ...stored };

  const due = APPEARANCE_PROMOTIONS.filter(
    (p) => ((stored[p.rev] as number | undefined) ?? 0) < p.current,
  );
  if (due.length === 0) return merged;

  const promoted: AppearancePrefs = { ...merged };
  for (const p of due) p.apply(promoted);
  // Write it back now rather than waiting for the next settings edit: the rev
  // has to be on disk for this to stay a ONE-time promotion. Without the write,
  // a user who switches the field back and never opens Settings again would be
  // re-promoted on every launch — worse than never changing the default.
  persist(STORAGE_KEYS.appearancePrefs, promoted);
  return promoted;
}

// ─── Slice interface ──────────────────────────────────────────────────────────

export interface SettingsSlice {
  shortcuts: Record<ShortcutAction, ShortcutBinding>;
  sidebarVisible: boolean;
  sidebarPrefs: SidebarPrefs;
  workspacePrefs: WorkspacePrefs;
  terminalPrefs: TerminalPrefs;
  notificationPrefs: NotificationPrefs;
  browserPrefs: BrowserPrefs;
  /** Numeric index-shortcut modifiers, one choice per family (issue #202). */
  keyboardPrefs: KeyboardPrefs;
  /** App UI theme — sidebar/tabbar/titlebar/pane chrome (issue #67). */
  appearancePrefs: AppearancePrefs;
  /** Prompt highlight / pin / anchor / outline (issue #207). */
  promptPrefs: PromptPrefs;
  /** Global quick-launch profiles surfaced in the `+` caret dropdown (issue #32). */
  quickLaunchProfiles: QuickLaunchProfile[];
  savedLayouts: SavedLayout[];
  /** Selected UI language (issue #56). */
  language: Language;
  /**
   * Bumped when ~/.wmux/locales is re-read (issue #147). Runtime-only: it
   * exists so `useT` has something to subscribe to, since swapping the
   * dictionaries in place changes no other store value and React would
   * otherwise keep the stale strings on screen until the next unrelated render.
   */
  localeRevision: number;
  /**
   * Broadcast-input mode (issue #64, tmux `synchronize-panes`): when on, typed
   * input + Enter fan out to every terminal pane in the workspace. Runtime-only
   * (deliberately not persisted) — it's a transient "drive all agents at once"
   * mode, dangerous to restore silently on the next launch.
   */
  broadcastInputActive: boolean;

  /**
   * Whether the transparency setting on screen is ahead of the window on
   * screen — true after switching into or out of plain-alpha mode, which
   * Electron fixes at window construction. Runtime-only: it describes this
   * window's state, not a preference, and is false again once it restarts.
   *
   * Lives here rather than in useWindowTransparency's own state because
   * Settings renders inside the same tree as App; a second call to the hook
   * would apply every backdrop change twice.
   */
  transparencyNeedsRestart: boolean;

  /** Result line for the last config import, and the undo it armed. */
  importStatus: string | null;
  importUndo: ImportUndo | null;

  setShortcut(action: ShortcutAction, binding: ShortcutBinding): void;
  resetShortcuts(): void;
  toggleSidebar(): void;
  setTransparencyNeedsRestart(value: boolean): void;
  setImportStatus(status: string | null): void;
  setImportUndo(undo: ImportUndo | null): void;
  setSidebarPrefs(prefs: Partial<SidebarPrefs>): void;
  setWorkspacePrefs(prefs: Partial<WorkspacePrefs>): void;
  setTerminalPrefs(prefs: Partial<TerminalPrefs>): void;
  setNotificationPrefs(prefs: Partial<NotificationPrefs>): void;
  setBrowserPrefs(prefs: Partial<BrowserPrefs>): void;
  setKeyboardPrefs(prefs: Partial<KeyboardPrefs>): void;
  setAppearancePrefs(prefs: Partial<AppearancePrefs>): void;
  setPromptPrefs(prefs: Partial<PromptPrefs>): void;
  setQuickLaunchProfiles(profiles: QuickLaunchProfile[]): void;
  setSavedLayouts(layouts: SavedLayout[]): void;
  setLanguage(language: Language): void;
  /** Re-read ~/.wmux/locales into the i18n registry and repaint (issue #147). */
  reloadUserLocales(payload: unknown): void;
  toggleBroadcastInput(): void;
}

/**
 * What an import overwrote, held so it can be handed back.
 *
 * Lives in the store rather than in TerminalSettings' own state because the
 * panel is mounted conditionally — `{activeTab === 'Terminal' && ...}` — so
 * component state dies the moment the user clicks over to General. Which is
 * exactly where an import sends them: it turns window transparency on and
 * raises the restart banner, and the natural next move is to go look at it.
 *
 * Deliberately NOT persisted. An undo that outlived the session would sit
 * there offering to revert a font size or an opacity the user had since
 * changed on purpose, and silently undoing deliberate work is worse than
 * offering no undo at all. Windows Terminal scopes its Discard Changes the
 * same way — only until you save — and cmux, which reads Ghostty's config in
 * place instead of copying it, has nothing to undo in the first place.
 */
export interface ImportUndo {
  terminal: Partial<TerminalPrefs>;
  appearance: Partial<AppearancePrefs>;
  /** What it would take back. The button on its own says nothing. */
  label: string;
}

// ─── Slice creator ────────────────────────────────────────────────────────────

export const createSettingsSlice: StateCreator<SettingsSlice> = (set) => ({
  // Brought up to SHORTCUT_DEFAULT_REV on load (#249) — see loadShortcuts.
  shortcuts:         loadShortcuts(),
  sidebarVisible:    true,
  sidebarPrefs:      { ...DEFAULT_SIDEBAR_PREFS,      ...loadPersisted<SidebarPrefs>(STORAGE_KEYS.sidebarPrefs) },
  workspacePrefs:    { ...DEFAULT_WORKSPACE_PREFS,    ...loadPersisted<WorkspacePrefs>(STORAGE_KEYS.workspacePrefs) },
  terminalPrefs:     { ...DEFAULT_TERMINAL_PREFS,     ...loadPersisted<TerminalPrefs>(STORAGE_KEYS.terminalPrefs) },
  notificationPrefs: { ...DEFAULT_NOTIFICATION_PREFS, ...loadPersisted<NotificationPrefs>(STORAGE_KEYS.notificationPrefs) },
  browserPrefs:      { ...DEFAULT_BROWSER_PREFS,      ...loadPersisted<BrowserPrefs>(STORAGE_KEYS.browserPrefs) },
  // Reconciled on load as well as on write: settings.json is user-editable, and
  // two families holding the same combo would leave one of them dead.
  keyboardPrefs:     loadKeyboardPrefs(),
  appearancePrefs:   loadAppearancePrefs(),
  promptPrefs:       loadPromptPrefs(),
  quickLaunchProfiles: loadPersistedArray<QuickLaunchProfile>(STORAGE_KEYS.quickLaunchProfiles),
  savedLayouts:      loadPersistedArray<SavedLayout>(STORAGE_KEYS.savedLayouts),
  language:          loadPersistedLanguage(),
  localeRevision:    getLocaleRevision(),
  broadcastInputActive: false,
  transparencyNeedsRestart: false,
  importStatus: null,
  importUndo: null,

  setShortcut(action: ShortcutAction, binding: ShortcutBinding): void {
    set((state) => {
      const merged = { ...state.shortcuts, [action]: binding };
      persist(STORAGE_KEYS.shortcuts, merged);
      return { shortcuts: merged };
    });
  },

  resetShortcuts(): void {
    persist(STORAGE_KEYS.shortcuts, DEFAULT_SHORTCUTS);
    set({ shortcuts: { ...DEFAULT_SHORTCUTS } });
  },

  toggleSidebar(): void {
    set((state) => ({ sidebarVisible: !state.sidebarVisible }));
  },

  setSidebarPrefs(prefs: Partial<SidebarPrefs>): void {
    set((state) => {
      const merged = { ...state.sidebarPrefs, ...prefs };
      persist(STORAGE_KEYS.sidebarPrefs, merged);
      return { sidebarPrefs: merged };
    });
  },

  setWorkspacePrefs(prefs: Partial<WorkspacePrefs>): void {
    set((state) => {
      const merged = { ...state.workspacePrefs, ...prefs };
      persist(STORAGE_KEYS.workspacePrefs, merged);
      return { workspacePrefs: merged };
    });
  },

  setTerminalPrefs(prefs: Partial<TerminalPrefs>): void {
    set((state) => {
      const merged = { ...state.terminalPrefs, ...prefs };
      persist(STORAGE_KEYS.terminalPrefs, merged);
      return { terminalPrefs: merged };
    });
  },

  setNotificationPrefs(prefs: Partial<NotificationPrefs>): void {
    set((state) => {
      const merged = { ...state.notificationPrefs, ...prefs };
      persist(STORAGE_KEYS.notificationPrefs, merged);
      return { notificationPrefs: merged };
    });
  },

  setBrowserPrefs(prefs: Partial<BrowserPrefs>): void {
    set((state) => {
      const merged = { ...state.browserPrefs, ...prefs };
      persist(STORAGE_KEYS.browserPrefs, merged);
      return { browserPrefs: merged };
    });
  },

  setKeyboardPrefs(prefs: Partial<KeyboardPrefs>): void {
    set((state) => {
      const merged = applyIndexModifiers(state.keyboardPrefs, prefs);
      persist(STORAGE_KEYS.keyboardPrefs, merged);
      return { keyboardPrefs: merged };
    });
  },

  setAppearancePrefs(prefs: Partial<AppearancePrefs>): void {
    set((state) => {
      const merged = { ...state.appearancePrefs, ...prefs };
      persist(STORAGE_KEYS.appearancePrefs, merged);
      return { appearancePrefs: merged };
    });
  },

  setPromptPrefs(prefs: Partial<PromptPrefs>): void {
    set((state) => {
      const candidate = { ...state.promptPrefs, ...prefs };
      // Clamped here rather than in the panel: the number input is not the only
      // writer — a settings.json edit and any future CLI both land here too.
      const merged = { ...candidate, pinLines: clampPinLines(candidate.pinLines) };
      persist(STORAGE_KEYS.promptPrefs, merged);
      return { promptPrefs: merged };
    });
  },

  setQuickLaunchProfiles(profiles: QuickLaunchProfile[]): void {
    persist(STORAGE_KEYS.quickLaunchProfiles, profiles);
    set({ quickLaunchProfiles: profiles });
  },

  setSavedLayouts(layouts: SavedLayout[]): void {
    persist(STORAGE_KEYS.savedLayouts, layouts);
    set({ savedLayouts: layouts });
  },

  setLanguage(language: Language): void {
    persist(STORAGE_KEYS.language, language);
    set({ language });
  },

  reloadUserLocales(payload: unknown): void {
    applyUserLocales(payload);
    set((state) => ({
      localeRevision: getLocaleRevision(),
      // The active language can vanish mid-session if the user deletes the file
      // that defined it. isLanguage() re-checks against the rebuilt registry, so
      // we fall back to a real language instead of rendering raw keys.
      language: isLanguage(state.language) ? state.language : detectDefaultLanguage(),
    }));
  },

  toggleBroadcastInput(): void {
    set((state) => ({ broadcastInputActive: !state.broadcastInputActive }));
  },

  setTransparencyNeedsRestart(value: boolean): void {
    set({ transparencyNeedsRestart: value });
  },

  setImportStatus(status: string | null): void {
    set({ importStatus: status });
  },

  setImportUndo(undo: ImportUndo | null): void {
    set({ importUndo: undo });
  },
});
