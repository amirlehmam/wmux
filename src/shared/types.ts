import type { BrowserHistory } from './browser-history';
import type { WorkspaceIndicator } from './workspace-indicator';
// ID types
export type WorkspaceId = `ws-${string}`;
export type PaneId = `pane-${string}`;
export type SurfaceId = `surf-${string}`;
export type WindowId = `win-${string}`;

// Split tree
//
// A leaf carries two independent locks (issue #481). `locked` keeps agents and
// moved tabs out; its name predates the split, so sessions saved before it keep
// their meaning with no migration. `sizeLocked` keeps the pane's size and place:
// splitting it, dragging a divider that would resize it and the layout verbs
// all refuse. See `store/pane-lock.ts`.
export type SplitNode =
  | { type: 'leaf'; paneId: PaneId; surfaces: SurfaceRef[]; activeSurfaceIndex: number; locked?: boolean; sizeLocked?: boolean }
  | { type: 'branch'; direction: 'horizontal' | 'vertical'; ratio: number; children: [SplitNode, SplitNode] };

/**
 * `prompts` is the prompt outline (issue #207) as a pane rather than an overlay.
 *
 * The overlay it joins is not replaced: an overlay is right for a glance and
 * wrong for a panel you keep open, because it floats over the terminal it is
 * describing and takes rows away from it. As a surface it splits, resizes and
 * persists like anything else, which is what "keep it open next to the terminal"
 * actually requires. Both drive the same per-surface prompt log, so neither is a
 * second implementation of anything.
 */
export type SurfaceType = 'terminal' | 'browser' | 'markdown' | 'diff' | 'code' | 'prompts' | 'git' | 'explorer';

/**
 * Which engine backs a `browser` surface.
 *
 * `web`   — the Electron <webview>. The default, always, and what every
 *           browser surface was before agent-browser existed.
 * `agent` — vercel-labs/agent-browser: a real Chrome driven by the CLI, shown
 *           through the Page viewer or its dashboard.
 *
 * Absent means `web`, so an older saved session restores correctly with no
 * migration (session-persistence.ts superset rule, #145).
 */
export type BrowserEngine = 'web' | 'agent';

export interface AgentBrowserTab {
  tabId: string;
  title: string;
  url: string;
  active: boolean;
}

export type AgentViewerInput =
  | { type: 'input_mouse'; eventType: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel';
      x: number; y: number; button: 'none' | 'left' | 'middle' | 'right'; clickCount: number;
      modifiers: number; deltaX?: number; deltaY?: number }
  | { type: 'input_keyboard'; eventType: 'keyDown' | 'rawKeyDown' | 'keyUp' | 'char'; key?: string; code?: string;
      text?: string; windowsVirtualKeyCode: number; modifiers: number };

export type AgentViewerAction =
  | { type: 'viewport'; width: number; height: number }
  | { type: 'insert-text'; text: string }
  | { type: 'copy' | 'paste' | 'back' | 'forward' | 'reload' }
  | { type: 'tab-new' }
  | { type: 'navigate'; url: string }
  | { type: 'tab-select' | 'tab-close'; tabId: string }
  | { type: 'visibility'; visible: boolean };

export type AgentViewerMessage =
  | { type: 'frame'; id: number; data: string; width: number; height: number }
  | { type: 'status'; connected: boolean; width: number; height: number }
  | { type: 'tabs'; tabs: AgentBrowserTab[] }
  | { type: 'url'; url: string }
  | { type: 'control-paused'; message: string }
  | { type: 'error'; message: string };

export interface AgentViewerEvent {
  surfaceId: string;
  token: string;
  revision: number;
  message: AgentViewerMessage;
}

export interface AgentViewerBridge {
  attach: (surfaceId: string, token: string) => Promise<void>;
  reconnect: (surfaceId: string, previousToken: string, token: string) => Promise<void>;
  reportFailure: (surfaceId: string, token: string, revision: number, failure: 'decode') => void;
  detach: (surfaceId: string, token: string) => void;
  ack: (surfaceId: string, token: string, id: number, drawn: boolean) => void;
  input: (surfaceId: string, token: string, revision: number, input: AgentViewerInput) => void;
  action: (surfaceId: string, token: string, revision: number, action: AgentViewerAction) => Promise<void>;
  onEvent: (callback: (event: AgentViewerEvent) => void) => () => void;
}

export interface WorktreeMetadata {
  repoRoot: string;      // the MAIN checkout, not this one
  branch: string;
  baseBranch: string;
  baseSha: string;       // D6 — the name moves, the SHA does not
  worktreePath: string;  // always under the wmux root; nothing else is removable
}

/**
 * How the close dialog ends a worktree workspace (#366). `keep` removes the
 * checkout only when git status (ignored files included) lists nothing and
 * never touches the branch; `discard` force-removes it and deletes the branch
 * main recorded. Anything else leaves the directory on disk.
 */
export type WorktreeCloseMode = 'keep' | 'discard';

export interface WorktreeRemoveResult {
  outcome: 'removed' | 'has-work' | 'not-ours' | 'absent' | 'left-behind' | 'error';
  /** Entries git status listed, for `has-work`. */
  count?: number;
  /** Discard only: whether `git branch -D` succeeded. */
  branchDeleted?: boolean;
  message?: string;
}

export interface WorktreeInspectResult {
  outcome: 'clean' | 'has-work' | 'not-ours' | 'absent' | 'error';
  count?: number;
  message?: string;
}

export interface SurfaceRef {
  id: SurfaceId;
  type: SurfaceType;
  customTitle?: string;
  /**
   * The name a TEMPLATE gave this tab — a quick-launch profile's name, a
   * manifest pane's `title` (#291). Not `customTitle`: that one is a name a
   * human chose (a rename, `agent spawn --label`) and outranks everything,
   * while a template name is only the tab's default — a program announcing
   * its own title (OSC 0/2) takes the label over, the way it does over a cwd.
   */
  defaultTitle?: string;
  /**
   * How this surface was ASKED to start: a bare executable, or a whole command
   * line such as `ssh user@host` (issue #78). Immutable once set — it is what
   * respawns the surface after a restart, so anything that overwrites it with
   * a resolved executable silently breaks restore for every spec that carries
   * arguments. The tab label wants the resolved value; that is `resolvedShell`.
   */
  shell?: string;
  /**
   * The executable `shell` actually resolved to, reported back by the PTY.
   * Display only — the tab caption uses it so a pane started with no spec at
   * all can still say "PowerShell" rather than "Terminal".
   */
  resolvedShell?: string;
  /**
   * Effective launch spec captured when the PTY starts, including an inherited
   * workspace/default spec's arguments. New terminals inherit it rather than
   * re-reading preferences that may have changed since this terminal started.
   */
  launchShell?: string;
  /** Per-surface color scheme override (bundled theme name or user-defined scheme name). */
  colorScheme?: string;
  /** Per-surface working directory override (quick-launch profiles — issue #32). */
  cwd?: string;
  /** Live working directory updated by shell integration on every prompt. */
  currentCwd?: string;
  /** Commands run once after the terminal PTY spawns (quick-launch profiles — issue #32). */
  startupCommands?: string[];
  /**
   * Extra environment for this terminal's shell (workspace manifests, #284).
   * Persisted as WRITTEN: a `${env:NAME}` reference stays a reference and is
   * resolved by PtyManager when the PTY spawns, so a value pulled from wmux's
   * own environment (a token, say) never lands in session.json.
   */
  env?: Record<string, string>;
  /**
   * Claude Code session this terminal was running when the session was saved
   * (issue #186). Written only into the PERSISTED copy of the tree, by
   * `stampClaudeSessionIds` in the main process — a live surface never carries
   * one, so it cannot go stale in the store. On restore, and only when
   * `workspacePrefs.restoreClaudeSessions` is on, the pane spawns with
   * `claude --resume <id>` prepended to its startup commands.
   */
  claudeSessionId?: string;
  /**
   * Where `claudeSessionId`'s transcript lives when it is not on Windows: `wsl`
   * for a Claude that ran inside a WSL pane (#428). The startup prune reads
   * only the Windows `~/.claude/projects`, so it keeps a `wsl` id rather than
   * calling it dead. Stamped and removed together with the id.
   */
  claudeSessionHost?: 'wsl';
  /**
   * The `CLAUDE_CONFIG_DIR` that `claudeSessionId` ran under, absent for the
   * default `~/.claude`. Its transcript lives there, so a resume needs it.
   * Stamped and removed together with the id.
   */
  claudeConfigDir?: string;
  /** Exact Codex conversation to resume, independently of Claude. */
  codexSessionId?: string;
  /**
   * OpenCode session to resume (#290), stamped by `stampOpencodeSessionIds`
   * from what wmux's OpenCode plugin reported. Restored as `opencode -s <id>`
   * when `workspacePrefs.restoreOpencodeSessions` is on.
   */
  opencodeSessionId?: string;
  /**
   * Antigravity CLI conversation to resume, stamped by `stampAgySessionIds`
   * from what wmux's agy plugin reported. Restored as `agy --conversation <id>`
   * when `workspacePrefs.restoreAgySessions` is on.
   */
  agySessionId?: string;
  /**
   * Qwen Code session to resume, stamped by `stampQwenSessionIds` from the
   * `session_id` wmux's Qwen hooks report. Restored as `qwen --resume <id>`
   * when `workspacePrefs.restoreQwenSessions` is on.
   */
  qwenSessionId?: string;
  /**
   * Omp session to resume, stamped by `stampOmpSessionIds` from what wmux's
   * omp extension reported. Restored as `omp --resume <path>` when
   * `workspacePrefs.restoreOmpSessions` is on.
   */
  ompSessionId?: string;
  /**
   * pi session FILE to resume (#382), stamped by `stampPiSessionFiles` from
   * what wmux's pi extension reported. Restored as `pi --session <path>` when
   * `workspacePrefs.restorePiSessions` is on.
   */
  piSessionFile?: string;
  /** Initial URL for a browser surface created from a quick-launch profile (issue #32). */
  url?: string;
  /** A browser surface's back/forward stack, restored on mount (#315). See shared/browser-history.ts. */
  browserHistory?: BrowserHistory;
  /**
   * Which engine backs this browser surface. Absent ⇒ 'web'. Read through
   * `engineOf()` rather than directly, so an absent or corrupt value can only
   * ever degrade to the safe engine.
   */
  browserEngine?: BrowserEngine;
  /** Rendered markdown content for a `markdown` surface (issue #54). Persisted so
   *  the content survives split-tree restructures that remount the pane. */
  markdownContent?: string;
  /** Basename of the file backing a `markdown` surface, shown as the tab label
   *  instead of the generic "Markdown" so multiple markdown tabs are
   *  distinguishable. Only set when the surface was populated from a file. */
  markdownFileName?: string;
  /** Absolute path of the file backing a `markdown` surface (issue #116). Shown
   *  in the pane toolbar, copyable, and what "reload from disk" re-reads.
   *  Deliberately absent for content pushed via `markdown.set_content` or an
   *  empty Ctrl+Shift+M scratch surface — pathless is a first-class state, not
   *  an error, since agent-pushed content is the original use case. */
  markdownFilePath?: string;
  /** Preview (rendered) vs source (raw, line-numbered) view of a `markdown`
   *  surface (issue #116). Persisted for the same reason as `markdownContent`:
   *  split-tree restructures remount the pane and would otherwise reset it. */
  markdownViewMode?: 'preview' | 'source';

  // ─── Project Git view (#362) ───────────────────────────────────────────────
  // The repository itself is `cwd` (pinned when the tab opens, like a Diff tab
  // opened from the explorer). These are the review CONTEXT, persisted so a
  // split-tree remount or a restart keeps it — and, the point of the request,
  // so focusing another agent's pane never moves it.

  /** Worktree under review (path as `git worktree list` prints it). */
  gitWorktree?: string;
  /** Base of the branch review (`develop`, `origin/main`, …). */
  gitBase?: string;
  gitMode?: 'working' | 'branch' | 'graph';
  gitGraphScope?: 'all' | 'local' | 'worktree';
  /** mtime of the backing file as of the last successful load or save (F3).
   *  Compared before overwriting so an agent rewriting the file under the pane
   *  is caught instead of silently losing to whoever saves last. */
  markdownFileMtime?: number;
  /** Buffer differs from what is on disk (F3). Shown as a `•` on the tab and
   *  confirmed before closing. Persisted with the content, so an unsaved edit
   *  survives a restart — and comes back still marked unsaved.
   *
   *  Read by the CODE surface too, despite the name. It is the one flag meaning
   *  "this surface has unsaved edits", and three places already act on it: the
   *  tab's `•`, the close confirmation, and the preview-tab recycler, which
   *  refuses to reuse a dirty tab for the next file. A second `codeDirty` would
   *  have had to be added to all three, and the one that got missed would have
   *  been the recycler — silently discarding the user's edits on their next
   *  click in the tree. */
  markdownDirty?: boolean;

  // ─── Code viewer surface ───────────────────────────────────────────────────
  // A read-only text view of a file the explorer opened. Deliberately its OWN
  // type rather than a flag on `markdown`: a .rs file in a surface labelled
  // markdown lies to `wmux markdown get`, to the tab icon, and to session
  // restore. Read-only is structural — CodePane has no editor — not a flag
  // every future feature has to remember to check.

  /** Absolute path of the file. ALWAYS set: a code surface is never pathless,
   *  which is the difference from `markdownFilePath` that lets the buffer go
   *  unpersisted. */
  codeFilePath?: string;
  /** Basename, used as the tab label. */
  codeFileName?: string;
  /** Path relative to the surface's explorer root. Carried because a reload
   *  goes back through `code.read-file`, which takes a relPath — rebuilding one
   *  would mean re-deriving the root in the renderer, which is exactly what the
   *  jail exists to prevent. */
  codeRelPath?: string;
  /**
   * The TERMINAL surface whose explorer root this file was read under.
   *
   * Persisted, and the reason a restored code tab can refill itself: main
   * addresses a code read by (surfaceId, relPath) where the surfaceId must be
   * a live, owned terminal — the code surface's OWN id has no PTY and no
   * reported cwd, so reading with it always answers `no_root`. Surface ids
   * survive a restore verbatim (replaceAllWorkspaces takes the saved splitTree
   * as-is), so the terminal this points at is the same one after a restart.
   */
  codeRootSurfaceId?: SurfaceId;
  /** Terminal whose jailed directory this dockable explorer follows (#405). */
  explorerRootSurfaceId?: SurfaceId;
  /**
   * The file's text. In-store only — STRIPPED by dropCodeContent before any
   * persistence, unlike markdownContent which is deliberately persisted.
   *
   * Two reasons, both concrete. dropEphemeralSurfaces promotes a leaf's only
   * clean ephemeral surface rather than dropping it, so a code preview tab
   * genuinely can reach session.json and a saved layout. And instantiateLayout
   * spreads every surface field through, so a persisted buffer would be reborn
   * as a stale ghost of a file in every workspace made from that layout — the
   * same failure workspace-slice.ts:276 describes for `ephemeral`.
   */
  codeContent?: string;
  /**
   * An explorer preview tab: the next single-click replaces it in place rather
   * than opening another tab. Cleared when the user promotes it (double-click,
   * Ctrl+click, or an edit). Never persisted — see the session mappers.
   */
  ephemeral?: boolean;
}

// ─── File explorer ───────────────────────────────────────────────────────────
// Directory ENUMERATION was the original capability here. MARKDOWN reads still
// go through markdown.readFile, which is unjailed by deliberate existing
// design; CODE reads go through code:read-file, which is jailed to the same
// root this enumeration uses and has no extension whitelist at all — the two
// are inverses of each other, and neither widens the other. Either way the
// renderer supplies no filesystem path at any point — only a surfaceId and a
// relative path, both of which main validates.

/**
 * Per-directory enumeration cap. Declared here rather than in explorer-fs.ts
 * because the renderer's "showing the first N entries" banner has to state the
 * same number, and a renderer may not import from src/main/.
 */
export const EXPLORER_MAX_ENTRIES = 2000;

export interface ExplorerEntry {
  name: string;
  kind: 'dir' | 'file' | 'symlink';
  size: number;
  mtimeMs: number;
  /**
   * Whether the tree offers this entry as clickable. A cheap NAME-based hint,
   * not a promise: the content sniff runs at open, so a viewable file can still
   * come back `binary`. Directories and symlinks are never viewable.
   */
  viewable: boolean;
}

export interface ExplorerListOk {
  /**
   * Absolute, realpath'd Windows root main resolved for this surface.
   *
   * NOT display-only: this is the ONLY spelling of the root the renderer may
   * build absolute paths from. The cwd a shell reports is not usable for that
   * — Git Bash reports `/c/Users/...`, and a PowerShell cwd can be a junction,
   * an 8.3 short name, or differently cased. Main normalizes and realpaths all
   * of those on the way in, so enumeration works either way, but a path the
   * renderer concatenates from the REPORTED cwd is a path `markdown.readFile`,
   * `markdown.reveal`, `markdown.openInApp` and the clipboard all choke on.
   */
  root: string;
  /** The listed directory relative to `root`, POSIX separators, '' for the root. */
  relPath: string;
  entries: ExplorerEntry[];
  /** Directory exceeded MAX_ENTRIES; `entries` is a prefix. */
  truncated: boolean;
  /**
   * Served from a remote host over ssh: `root` is a path THERE, not a local
   * folder. The renderer uses it to hide the actions that act on local paths
   * (reveal, open in the default app) and to point the Diff tab at the target
   * instead of pinning `root` as if it were local. Absent for a local listing.
   */
  remote?: true;
}

export type ExplorerErrorCode =
  | 'no_root'         // surface has reported no cwd yet
  | 'remote'          // surface is inside ssh; its cwd is not a local path
  | 'invalid_path'    // relPath failed the Windows path policy
  | 'outside_root'    // escaped the jail
  | 'not_found'
  | 'not_a_directory'
  | 'binary'          // deny-listed extension, or the content sniff rejected it
  | 'executable'      // a shell action refused to launch a program or script
  | 'too_large'       // exceeds MAX_CODE_BYTES
  | 'denied'          // EACCES/EPERM
  | 'read_failed'
  // ─── Write-side codes ──────────────────────────────────────────────────────
  | 'not_granted'     // never opened into a live pane in this window — see file-grants.ts
  | 'conflict'        // changed on disk since it was read; the save was REFUSED, not merged
  | 'write_failed'
  // ─── Remote (ssh) explorer ───────────────────────────────────────────
  | 'no_file'         // dropped items that are not files on disk (the contents of an opened zip, an attachment)
  | 'ssh-unreachable'; // the workspace's remote host could not be reached over ssh; nothing local is shown instead

/** `error` stays English for main-process callers; `code` is what the renderer
 *  maps to a translation key. Same split as MarkdownReadError (commit 82a779f). */
export interface ExplorerListError { error: string; code: ExplorerErrorCode }

export type ExplorerListResult = ExplorerListOk | ExplorerListError;

export type TerminalFileLinkTarget =
  | { kind: 'jailed'; relPath: string; absPath: string; name: string; viewable: boolean }
  | { kind: 'markdown'; absPath: string; name: string };

export type TerminalFileLinkResult = TerminalFileLinkTarget | ExplorerListError;

// ─── Explorer: copying files in by drag and drop ────────────────────────────

/** Where a copy job is. `awaiting-conflict` is the only state that waits for the user. */
export type ExplorerTransferState =
  | 'scanning'
  | 'running'
  | 'awaiting-conflict'
  | 'done'
  | 'cancelled'
  | 'failed';

/** How a name that already exists in the folder is dealt with. Only ever the user's answer. */
export type ExplorerConflictAction = 'replace' | 'keep-both' | 'skip';

/**
 * One job's progress, pushed from main on `EXPLORER_TRANSFER_PROGRESS`. It
 * carries counts and the BASE NAME of the file being copied, never a path: the
 * renderer already knows where it dropped to.
 */
export interface ExplorerTransferProgress {
  jobId: string;
  /** Which way the files go: `in` is a drop on the explorer, `out` a file being dragged out of it. */
  direction?: 'in' | 'out';
  surfaceId: string;
  /** The folder dropped on, relative to the explorer root ('' = the root). */
  destRelPath: string;
  state: ExplorerTransferState;
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  /** Entries the user chose to Skip, plus links and special files, which are never copied. */
  skipped: number;
  /** Files that could not be copied; the job carries on past them. */
  failed: number;
  /** Base name of the file being copied, or of the name waiting for an answer. */
  current: string;
  /** Why the job failed as a whole, or the first reason a file failed. */
  error?: ExplorerErrorCode;
  /**
   * How a file going out ended well: `dragged` when the drag it was fetched for started by itself (the
   * button was still held), `ready` when the button was let go first and it has to be dragged again, `saved`
   * when Download to… wrote it to the folder the user chose.
   */
  outcome?: 'dragged' | 'ready' | 'saved';
  /** What a file going out is for: a `drag` it is being fetched for, or a `save` the user asked for. */
  purpose?: 'drag' | 'save';
}

export type ExplorerTransferStart = { jobId: string } | ExplorerListError;

/**
 * One changed file, as the explorer's +N/-N column consumes it.
 *
 * Structurally the `ChangedFile` main/diff-provider.ts already produces — named
 * separately here only because `shared/` may not import from `main/`. The two
 * are pinned together by a test rather than by a comment, so a field added on
 * one side cannot silently go missing on the other.
 *
 * `path` is POSIX-separated and relative to the root, matching both git's own
 * output and what `listDir` puts on the wire. Every consumer keys on that one
 * spelling; nothing downstream re-derives it with `path.sep`.
 */
export interface ExplorerDiffEntry {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
}

export interface ExplorerDiffOk {
  root: string;
  files: ExplorerDiffEntry[];
  /**
   * Which baseline produced these numbers, so the panel can say so rather than
   * leaving the user to guess whether `+55` means "since my last commit" or
   * "since I opened wmux". They are genuinely different questions and the
   * provider picks between them on its own.
   */
  baseline: 'git' | 'snapshot';
}

export type ExplorerDiffResult = ExplorerDiffOk | ExplorerListError;

/**
 * How the panes of a NEW workspace are arranged (issue #212).
 *
 * Lives in shared rather than beside the builder in the renderer's split-utils
 * because both sides of the wire need the same vocabulary: `~/.wmux/config.toml`
 * is read and validated in main, and the tree is built in the renderer. Two
 * copies of a string union is two lists that can disagree about what a layout
 * name means, with the mismatch showing up as a silently ignored setting.
 *
 * `single` is not here on purpose — it is `panes = 1`, and user-config
 * normalises that spelling away before the value ever reaches a builder.
 */
export type WorkspaceLayout = 'grid' | 'columns' | 'rows' | 'left' | 'down';

/** One pane of a workspace manifest, as main hands it to the renderer (#284). */
export interface ManifestPaneSpec {
  /** The manifest's pane id; the key main gets a surface id back under. */
  key: string;
  title: string;
  cwd: string;
  env: Record<string, string>;
}

/** What main asks a window to build for a workspace manifest (#284). No commands: main types those. */
export interface ManifestWorkspaceSpec {
  title: string;
  cwd: string;
  layout?: WorkspaceLayout;
  panes: ManifestPaneSpec[];
  browser?: { tabs: string[]; active: number };
}

/**
 * A user-saved pane layout: geometry plus whatever each pane's surface was
 * already running (shell/cwd/startupCommands) at the moment it was captured
 * from a live workspace. Multiple can be saved; one may be marked the default
 * applied to every new workspace (`WorkspacePrefs.defaultLayoutId`), and any
 * of them can also be applied on demand.
 *
 * `splitTree`'s pane/surface ids are stale the instant this is saved — always
 * pass it through `instantiateLayout()` before handing it to a workspace, so
 * two workspaces never share a pane/surface id (breaks PTY re-attachment).
 */
export interface SavedLayout {
  id: string;
  name: string;
  splitTree: SplitNode;
  createdAt: number;
}

/**
 * Quick-launch profile (issue #32): a one-click tab preset surfaced in the `+`
 * caret dropdown. Lets a user open a terminal that auto-`cd`s and runs startup
 * commands, picks a specific shell, or opens a browser tab at a fixed URL.
 * Two scopes: `global` (user settings) and `project` (committed `.wmux.json`).
 */
export interface QuickLaunchProfile {
  id: string;
  name: string;
  /** Short glyph/emoji shown in the dropdown (optional). */
  icon?: string;
  type: SurfaceType;
  /** Terminal: shell executable override (falls back to the workspace shell). */
  shell?: string;
  /** Terminal/browser: working directory. Relative paths resolve against the workspace cwd. */
  cwd?: string;
  /** Terminal: commands run once after the PTY spawns. */
  startupCommands?: string[];
  /** Browser: initial URL to open. */
  url?: string;
  /** Provenance, set at load time (not persisted in config). */
  source?: 'global' | 'project';
}

// Workspace
export interface WorkspaceInfo {
  id: WorkspaceId;
  title: string;
  /**
   * True when wmux picked `title` (`Workspace N`, a layout instance, the
   * tab-derived name) rather than a person or a caller. Only such a name gives
   * way to the window title a terminal's program sets; a rename clears it.
   * Absent on sessions saved before it existed, so their names stay fixed.
   */
  titleIsDefault?: boolean;
  customColor?: string;
  /**
   * A pill set from outside via `wmux set-indicator`. In memory only: whoever
   * sets it sets it again on every launch, so a saved copy could only go stale.
   */
  indicator?: WorkspaceIndicator;
  pinned: boolean;
  shell: string;
  splitTree: SplitNode;
  unreadCount: number;
  gitBranch?: string;
  gitDirty?: boolean;
  cwd?: string;
  /**
   * Git worktree metadata if this workspace is an isolated worktree.
   * Note: this is NOT cwd: cwd is rewritten by report_pwd on every prompt (§5.3),
   * so an agent running cd .. moves it.
   */
  worktree?: WorktreeMetadata;
  /**
   * The WSL fallback survives a neighbouring Windows pane's cwd report. May be
   * POSIX, a drive path or WSL UNC: wsl.exe --cd accepts all three spellings.
   */
  posixCwd?: string;
  prNumber?: number;
  prStatus?: 'open' | 'merged' | 'closed';
  prLabel?: string;
  // Which surface reported the currently-shown PR (issue #4 continued). Every
  // PowerShell pane in a workspace polls its own PR independently and all of
  // them write these same workspace-scoped fields, so without an owner a
  // `clear_pr` from one pane can wipe a PR a DIFFERENT pane just reported.
  // Gates `clear_pr` in `applyPrCommand` (pr-metadata.ts) and the badge's
  // teardown-on-close in `surface-slice.ts`.
  prSurfaceId?: SurfaceId;
  ports?: number[];
  notificationText?: string;
  shellState?: 'idle' | 'running' | 'interrupted';
  // Manual pin of the sidebar status indicator (issue #81). When set it wins
  // over all detection (shell integration, Claude observer/hooks); cleared
  // (undefined) means automatic.
  statusOverride?: 'running' | 'idle';
  browserUrl?: string;
  /** The side panel's back/forward stack (#315), kept beside browserUrl. */
  browserHistory?: BrowserHistory;
  browserWidth?: number;
  /** Workspace-local visibility; absent in sessions saved before it was persisted. */
  browserOpen?: boolean;
  /** Runtime only: a CLI reveal mounts on blank so the old URL cannot delay navigation. */
  browserPanelStartBlank?: boolean;
  /** The side browser was promoted to a tile; startup must not duplicate it. */
  browserPanelDocked?: boolean;
  explorerOpen?: boolean;
  /**
   * The user closed the explorer while `explorerOpenByDefault` was on (#320).
   * That pref otherwise reopens the panel on every workspace switch, so the
   * close is remembered separately from `explorerOpen`; reopening clears it.
   */
  explorerDismissed?: boolean;
  explorerWidth?: number;
  /** Expanded dirs by root path, POSIX separators. Capped at 8 roots, LRU. */
  explorerExpanded?: Record<string, string[]>;
  /**
   * Whether the explorer lists dotfiles and filtered names. Per-workspace, the
   * same scope as `explorerOpen` and `explorerWidth` — the panel is a view onto
   * one workspace's tree, so a repo where `.github/` matters does not drag a
   * repo where it is noise along with it.
   */
  explorerShowHidden?: boolean;
  /**
   * The workspace is in the sidebar but nothing of it is running (#504): no
   * shells, no emulators, no pages. Selecting it wakes it. Never true for the
   * active workspace. Persisted, so it stays asleep across a restart.
   */
  asleep?: boolean;
}

// Surface
export interface SurfaceInfo {
  id: SurfaceId;
  type: SurfaceType;
  title?: string;
}

// Pane
export interface PaneInfo {
  id: PaneId;
  surfaces: SurfaceInfo[];
  activeSurfaceId: SurfaceId;
}

// Window
export interface WindowInfo {
  id: WindowId;
  bounds: { x: number; y: number; width: number; height: number };
  workspaceIds: WorkspaceId[];
  activeWorkspaceId: WorkspaceId;
}

// Theme
export interface ThemeConfig {
  name: string;
  background: string;
  foreground: string;
  cursor: string;
  cursorText: string;
  selectionBackground: string;
  selectionForeground: string;
  palette: string[]; // 16 ANSI colors
  fontFamily: string;
  fontSize: number;
  backgroundOpacity: number;
}

// Notification
export interface NotificationInfo {
  id: string;
  surfaceId: SurfaceId;
  workspaceId: WorkspaceId;
  paneId?: PaneId;
  text: string;
  title?: string;
  timestamp: number;
  read: boolean;
}

// Agent system
export type AgentId = `agent-${string}`;

export interface AgentInfo {
  agentId: AgentId;
  surfaceId: SurfaceId;
  paneId: PaneId;
  workspaceId: WorkspaceId;
  label: string;
  cmd: string;
  status: 'spawning' | 'running' | 'exited';
  exitCode?: number;
  pid?: number;
  spawnTime: number;
}

export interface AgentSpawnParams {
  cmd: string;
  label: string;
  cwd?: string;
  env?: Record<string, string>;
  paneId?: PaneId;
  workspaceId?: WorkspaceId;
  /** Replace the target pane's sole idle default terminal tab instead of appending. */
  replaceTab?: boolean;
}

export interface AgentBatchParams {
  agents: AgentSpawnParams[];
  strategy: 'distribute' | 'stack' | 'split';
  workspaceId?: WorkspaceId;
}

// CDP Browser API
export interface CDPSnapshot {
  tree: string;
  refCount: number;
}

// Shell
export interface ShellInfo {
  name: string;
  command: string;
  args: string[];
  available: boolean;
}

// Sidebar metadata
export interface SidebarMetadata {
  gitBranch?: string;
  gitDirty?: boolean;
  cwd?: string;
  prNumber?: number;
  prStatus?: string;
  prLabel?: string;
  prSurfaceId?: SurfaceId;
  ports?: number[];
  notificationText?: string;
  shellState?: 'idle' | 'running' | 'interrupted';
  statusEntries?: Record<string, string>;
  progress?: { value: number; label?: string };
  logs?: Array<{ level: string; message: string; timestamp: number }>;
}

// Saved session (user-named layout snapshot)
export interface SavedSession {
  name: string;
  savedAt: number;
  workspaces: Array<{
    title: string;
    titleIsDefault?: boolean;
    customColor?: string;
    shell: string;
    cwd: string;
    // The POSIX/WSL directory, kept apart from `cwd` because a pwsh pane's
    // report overwrites the latter with a Win32 path and strands every WSL pane
    // in the workspace on `--cd ~`. Optional: sessions saved before this field
    // existed recover via the isPosixPath(cwd) seed in replaceAllWorkspaces.
    posixCwd?: string;
    splitTree: SplitNode;
    browserUrl?: string;
    browserHistory?: BrowserHistory;
    // Both written since 0.4x; declared here as of #145, which was caused by a
    // save path quietly dropping fields the type never mentioned.
    browserWidth?: number;
    browserOpen?: boolean;
    browserPanelDocked?: boolean;
    // Declared here for the same reason browserWidth is: #145 was a save path
    // quietly dropping fields the type never mentioned.
    explorerOpen?: boolean;
    explorerDismissed?: boolean;
    explorerWidth?: number;
    explorerExpanded?: Record<string, string[]>;
    explorerShowHidden?: boolean;
    asleep?: boolean;
    pinned?: boolean;
  }>;
  sidebarWidth: number;
  // Optional for backward-compat with pre-0.7.6 sessions.
  terminalPrefs?: {
    fontFamily: string;
    fontSize: number;
    theme: string;
    cursorStyle: 'block' | 'underline' | 'bar';
    cursorBlink: boolean;
    scrollbackLines: number;
    userColorSchemes: Record<string, {
      background?: string;
      foreground?: string;
      cursor?: string;
      cursorText?: string;
      selectionBackground?: string;
      selectionForeground?: string;
      palette?: string[];
    }>;
  };
}

/**
 * What main decided a paste or drop should type into the terminal.
 *
 * The renderer only inserts `text` and reports `failure`; every decision —
 * is this pane remote, is upload enabled, did scp work — was already made.
 */
export interface InsertionResult {
  /** Text to type, or null when nothing should be inserted. */
  text: string | null;
  /**
   * Set when an upload failed. Carried in pieces rather than as a finished
   * sentence so the renderer can translate it.
   */
  failure?: { destination: string; detail: string };
}

/** Only final saves carry a token and the single main-owned shutdown deadline. */
export interface SessionSaveRequest {
  token: string;
  deadline: number;
}

// IPC channel names
export const IPC_CHANNELS = {
  DICTATION_COMMAND: 'dictation:command',
  DICTATION_STATE: 'dictation:state',
  // PTY
  PTY_CREATE: 'pty:create',
  PTY_WRITE: 'pty:write',
  PTY_RESIZE: 'pty:resize',
  PTY_CLEAR: 'pty:clear',
  PTY_KILL: 'pty:kill',
  // Renderer → main: stop a workspace's shells, get its tree back with the conversations to resume (#504).
  PTY_SLEEP: 'pty:sleep',
  PTY_HAS: 'pty:has',
  PTY_DATA: 'pty:data',
  PTY_EXIT: 'pty:exit',
  // Renderer → main: characters of PTY_DATA xterm has parsed (flow control, #484).
  PTY_ACK: 'pty:ack',
  // Renderer → main: the window's workspace / pane / surface layout (#484, shared/topology.ts).
  TOPOLOGY_PUBLISH: 'topology:publish',
  TERMINAL_HISTORY_STATE: 'terminal-history:state',
  TERMINAL_HISTORY_GET_STATE: 'terminal-history:get-state',
  TERMINAL_HISTORY_SET_ENABLED: 'terminal-history:set-enabled',
  TERMINAL_HISTORY_BINDING: 'terminal-history:binding',
  TERMINAL_HISTORY_READ: 'terminal-history:read',
  TERMINAL_HISTORY_CHECKPOINT: 'terminal-history:checkpoint',
  // Remote file upload (ssh panes) — main resolves the whole paste/drop
  REMOTE_RESOLVE_PASTE: 'remote:resolve-paste',
  REMOTE_RESOLVE_DROP: 'remote:resolve-drop',
  // Workspace
  WORKSPACE_CREATE: 'workspace:create',
  WORKSPACE_CLOSE: 'workspace:close',
  WORKSPACE_SELECT: 'workspace:select',
  WORKSPACE_RENAME: 'workspace:rename',
  WORKSPACE_LIST: 'workspace:list',
  WORKSPACE_REORDER: 'workspace:reorder',
  WORKSPACE_MOVE_TO_WINDOW: 'workspace:moveToWindow',
  // Surface
  SURFACE_CREATE: 'surface:create',
  SURFACE_CLOSE: 'surface:close',
  SURFACE_FOCUS: 'surface:focus',
  SURFACE_LIST: 'surface:list',
  SURFACE_READ_TEXT: 'surface:readText',
  SURFACE_SEND_TEXT: 'surface:sendText',
  SURFACE_SEND_KEY: 'surface:sendKey',
  SURFACE_TRIGGER_FLASH: 'surface:triggerFlash',
  // Pane
  PANE_SPLIT: 'pane:split',
  PANE_CLOSE: 'pane:close',
  PANE_FOCUS: 'pane:focus',
  PANE_ZOOM: 'pane:zoom',
  WINDOW_ZOOM: 'window:zoom',
  /** Back to 100 % (#493): Ctrl+0 resets the window along with the focused pane. */
  WINDOW_ZOOM_RESET: 'window:zoom-reset',
  /** Skills and MCP servers the agents would load for a surface's folder (#492). See agent-inventory.ts. */
  AGENT_INVENTORY_GET: 'agent-inventory:get',
  PANE_LIST: 'pane:list',
  // Notification
  NOTIFICATION_FIRE: 'notification:fire',
  NOTIFICATION_LIST: 'notification:list',
  NOTIFICATION_CLEAR: 'notification:clear',
  NOTIFICATION_JUMP: 'notification:jump',
  NOTIFICATION_SOUND_PICK: 'notification:sound-pick',
  NOTIFICATION_SOUND_GET: 'notification:sound-get',
  // Settings
  AGENT_ANSWER: 'agent:answer',
  /** Bootstrap for AGENT_STATE, which is delta-only — a new window starts blind. */
  AGENT_STATE_LIST: 'agent:state-list',
  /**
   * Which agent a surface is running: `{ surfaceId, kind, source }`.
   *
   * A separate channel from AGENT_STATE because it answers a different question
   * (WHO, not HOW) and has a different source of truth. Carries the derived
   * agent KIND only — never the command line it was derived from, which is the
   * user's full typed input and routinely holds credentials.
   */
  AGENT_IDENTITY: 'agent:identity',
  AGENT_IDENTITY_LIST: 'agent:identity-list',
  /**
   * Renderer → main mirror of what the detection loop decided, so the CLI and
   * the pipe can answer without interrupting the thread that draws terminals.
   * Carries the VERDICT, never the screen text it was read from.
   */
  AGENT_DETECTION: 'agent:detection',
  /** Main → renderer: bundled manifests with user overrides applied. */
  AGENT_DETECTION_MANIFESTS: 'agent:detection-manifests',
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
  SETTINGS_CHANGED: 'settings:changed',
  // Keep Awake
  AWAKE_GET_STATE: 'awake:getState',
  AWAKE_SET_MODE: 'awake:setMode',
  AWAKE_SET_PREVENT_DISPLAY_SLEEP: 'awake:setPreventDisplaySleep',
  AWAKE_STATE_CHANGED: 'awake:stateChanged',
  // The password that opens wmux (#473). Main owns the state: app-lock.ts.
  APP_LOCK_GET_STATE: 'appLock:getState',
  APP_LOCK_UNLOCK: 'appLock:unlock',
  APP_LOCK_LOCK: 'appLock:lock',
  APP_LOCK_SET_PASSWORD: 'appLock:setPassword',
  APP_LOCK_REMOVE_PASSWORD: 'appLock:removePassword',
  APP_LOCK_STATE_CHANGED: 'appLock:stateChanged',
  // Window
  WINDOW_CREATE: 'window:create',
  WINDOW_CLOSE: 'window:close',
  WINDOW_FOCUS: 'window:focus',
  WINDOW_LIST: 'window:list',
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE: 'window:maximize',
  WINDOW_IS_MAXIMIZED: 'window:isMaximized',
  /** Seed for WINDOW_FOCUS_CHANGED, which only reports changes. */
  WINDOW_IS_FOCUSED: 'window:isFocused',
  /**
   * Main → renderer: the OS window gained or lost focus. From main because the
   * renderer's own `blur` also fires when focus moves into a browser pane's
   * `<webview>`, which is still this window.
   */
  WINDOW_FOCUS_CHANGED: 'window:focusChanged',
  WINDOW_SET_PROGRESS: 'window:setProgress',
  /** Flash this window's taskbar button — an agent started waiting on the user. */
  WINDOW_FLASH: 'window:flash',
  WINDOW_SET_BACKDROP: 'window:setBackdrop',
  WINDOW_SUPPORTS_BACKDROP: 'window:supportsBackdrop',
  WINDOW_CLOSE_SELF: 'window:closeSelf',
  WINDOW_IS_FRAMELESS: 'window:isFrameless',
  /** Renderer → main: the titlebar's colours, for the native caption buttons. */
  WINDOW_SET_TITLEBAR_COLORS: 'window:setTitleBarColors',
  WINDOW_RELAUNCH: 'window:relaunch',
  // Config
  CONFIG_GET_THEME: 'config:getTheme',
  CONFIG_GET_THEME_LIST: 'config:getThemeList',
  CONFIG_IMPORT_WT: 'config:importWindowsTerminal',
  CONFIG_IMPORT_GHOSTTY: 'config:importGhostty',
  CONFIG_GET_USER_CONFIG: 'config:getUserConfig',
  CONFIG_RELOAD_USER_CONFIG: 'config:reloadUserConfig',
  CONFIG_USER_CONFIG_UPDATED: 'config:userConfigUpdated',
  // System
  SYSTEM_GET_SHELLS: 'system:getShells',
  SYSTEM_GET_FONTS: 'system:getFonts',
  SYSTEM_OPEN_EXTERNAL: 'system:openExternal',
  SYSTEM_GET_VERSION: 'system:getVersion',
  SYSTEM_PICK_FOLDER: 'system:pickFolder',
  SYSTEM_GET_CONTEXT_MENU: 'system:getContextMenu',
  SYSTEM_SET_CONTEXT_MENU: 'system:setContextMenu',
  SYSTEM_GET_SHOULD_USE_DARK_COLORS: 'system:getShouldUseDarkColors',
  // Windows shell icon cache (issues #137/#226): the Explorer restart behind a
  // native confirm, and the once-per-update "your taskbar may lag" notice.
  SYSTEM_REFRESH_ICON_CACHE: 'system:refreshIconCache',
  SYSTEM_TAKE_ICON_CHANGE_NOTICE: 'system:takeIconChangeNotice',
  SYSTEM_NATIVE_THEME_UPDATED: 'system:nativeThemeUpdated',
  // Metadata events (main → renderer)
  METADATA_UPDATE: 'metadata:update',
  // GPU watchdog (issue #229). Renderer → main: "no frame for N s while
  // visible"; main → renderer: "the GPU process was restarted" (a bell notice).
  GPU_STALL: 'gpu:stall',
  GPU_RESTARTED: 'gpu:restarted',
  // Agent
  AGENT_SPAWN: 'agent:spawn',
  AGENT_SPAWN_BATCH: 'agent:spawn-batch',
  AGENT_STATUS: 'agent:status',
  AGENT_LIST: 'agent:list',
  AGENT_KILL: 'agent:kill',
  AGENT_UPDATE: 'agent:update',
  // CDP (browser.* pipe methods map to these internal IPC channels)
  CDP_ATTACH: 'cdp:attach',
  CDP_DETACH: 'cdp:detach',
  BROWSER_FOCUS_DEVTOOLS: 'browser:focus-devtools',
  CDP_NAVIGATE: 'cdp:navigate',
  CDP_SNAPSHOT: 'cdp:snapshot',
  CDP_CLICK: 'cdp:click',
  CDP_TYPE: 'cdp:type',
  CDP_FILL: 'cdp:fill',
  CDP_SCREENSHOT: 'cdp:screenshot',
  CDP_GET_TEXT: 'cdp:get-text',
  CDP_EVAL: 'cdp:eval',
  CDP_WAIT: 'cdp:wait',
  /**
   * agent-browser engine control for ONE browser surface (renderer → main).
   *
   * Distinct from the `browser.*`/CDP channels above, which run a verb against
   * whichever engine a surface already has: these change WHICH engine it has,
   * plus the install flow that makes `agent` reachable at all. The renderer
   * cannot do any of it itself — the binary, the session registry and the
   * dashboard refcount all live in main.
   */
  AGENT_BROWSER_ENABLE: 'agent-browser:enable',
  AGENT_BROWSER_DISABLE: 'agent-browser:disable',
  AGENT_BROWSER_STATUS: 'agent-browser:status',
  AGENT_BROWSER_INSTALL: 'agent-browser:install',
  AGENT_VIEWER_ATTACH: 'agent-viewer:attach',
  AGENT_VIEWER_RECONNECT: 'agent-viewer:reconnect',
  AGENT_VIEWER_FAILURE: 'agent-viewer:failure',
  AGENT_VIEWER_DETACH: 'agent-viewer:detach',
  AGENT_VIEWER_ACK: 'agent-viewer:ack',
  AGENT_VIEWER_INPUT: 'agent-viewer:input',
  AGENT_VIEWER_ACTION: 'agent-viewer:action',
  AGENT_VIEWER_EVENT: 'agent-viewer:event',
  /**
   * The back/forward stack of a browser pane's webview, read so it can be
   * persisted (#315). Takes the guest's webContentsId and answers only for a
   * guest hosted by the window that asks.
   */
  BROWSER_GET_HISTORY: 'browser:get-history',
  /**
   * A shortcut-shaped key pressed inside a browser pane's page (main → the
   * window hosting that guest). The page keeps the key; the desktop decides
   * whether one of its tab-level actions answers it. See webview-guest-keys.ts.
   */
  BROWSER_GUEST_KEY: 'browser:guest-key',
  /**
   * Pop the browser panel's right-click menu (#439) over the asking window
   * (renderer → main, invoke). Takes labelled items, answers the chosen
   * action or null. See shared/browser-context-menu.ts.
   */
  BROWSER_CONTEXT_MENU: 'browser:context-menu',
  /**
   * The menu's Copy image (renderer → main, invoke): takes the guest's
   * webContentsId, answers whether it copied. Main copies at the guest's own
   * last right-click point, and only for a guest hosted by the asking window.
   * See copyGuestImage in browser-tools.ts.
   */
  BROWSER_COPY_IMAGE: 'browser:copy-image',
  /**
   * main → host window: a browser pane's guest asked to open a link in a new
   * tab (Ctrl+click or middle-click). Carries the guest's webContentsId, so the
   * pane hosting that guest is the one that answers, and the http(s) url.
   */
  BROWSER_OPEN_IN_NEW_TAB: 'browser:open-in-new-tab',
  // Active workspace query (renderer → main)
  GET_ACTIVE_WORKSPACE: 'get-active-workspace',
  // Hook events (Claude Code hooks → main → renderer)
  HOOK_EVENT: 'hook:event',
  // Claude Code activity (parsed from PTY output → renderer)
  CLAUDE_ACTIVITY: 'claude:activity',
  // Declared agent run state (pane.report_agent → main → renderer, issue #128)
  AGENT_STATE: 'agent:state',
  // Automatic and named sessions
  SESSION_REQUEST: 'session:request',
  SESSION_SAVE: 'session:save',
  SESSION_HISTORY_DONE: 'session:history-done',
  SESSION_SAVE_NAMED: 'session:save-named',
  SESSION_LOAD_NAMED: 'session:load-named',
  SESSION_LOAD_STARTUP_FALLBACK: 'session:load-startup-fallback',
  SESSION_LIST_NAMED: 'session:list-named',
  /** Pick a wmux.workspace.json and open it (#284). Main does all of it. */
  WORKSPACE_FILE_OPEN: 'workspace-file:open',
  SESSION_DELETE_NAMED: 'session:delete-named',
  // Auto-saved session (the rolling 30s snapshot the main process writes)
  SESSION_LOAD_AUTO: 'session:load-auto',
  // Diff viewer
  DIFF_GET_FILES: 'diff:get-files',
  DIFF_GET_DIFF: 'diff:get-diff',
  DIFF_UPDATE: 'diff:update',
  // The project Git view (#362): one tagged, read-only request per call.
  GIT_VIEW: 'git:view',
  // Markdown viewer (issue #54) — file picker for the manual "open markdown" UI
  MARKDOWN_OPEN_FILE: 'markdown:open-file',
  // Markdown viewer (issue #116) — path-aware surfaces: re-read a known file
  // (reload / drag-and-drop) plus the two read-only shell actions. All three go
  // through the guards in main/markdown-file.ts.
  MARKDOWN_READ_FILE: 'markdown:read-file',
  MARKDOWN_REVEAL: 'markdown:reveal',
  MARKDOWN_OPEN_IN_APP: 'markdown:open-in-app',
  // F3 (issue #116) — the first renderer→disk writes in this surface. Both go
  // through the grant set in ./markdown-grants; save-as is also what mints a
  // grant for a surface that had no backing file.
  MARKDOWN_SAVE_FILE: 'markdown:save-file',
  MARKDOWN_SAVE_AS: 'markdown:save-as',
  MARKDOWN_STAT_FILE: 'markdown:stat-file',
  // Issue #380 — a local image a markdown document names, read by main and
  // returned as a data: URL. Image types only, by extension AND bytes; see
  // main/markdown-image.ts for why the document path is a base, not a grant.
  MARKDOWN_READ_IMAGE: 'markdown:read-image',
  // File explorer: directory enumeration, jailed to the surface's root in main.
  EXPLORER_LIST_DIR: 'explorer:list-dir',
  // Per-file change counts for the tree's +N/-N column. Takes a surfaceId and
  // NOT a cwd: `diff:get-files` above answers the same question from an
  // absolute path the renderer supplies, which predates the explorer's jail and
  // is exactly the pattern it exists to reject. Both call the same
  // diff-provider, so the two views can never disagree about what changed.
  EXPLORER_DIFF_STATS: 'explorer:diff-stats',
  // Code viewer: read one text file, jailed to the same root list-dir uses.
  CODE_READ_FILE: 'code:read-file',
  // Write it back. Jail + grant set + mtime guard — see main/file-grants.ts for
  // why a jail alone is not the whole answer.
  CODE_WRITE_FILE: 'code:write-file',
  // A markdown read that goes THROUGH the jail, and therefore mints a grant.
  // Distinct from MARKDOWN_READ_FILE, which takes a renderer-supplied absolute
  // path and mints nothing.
  EXPLORER_READ_MARKDOWN: 'explorer:read-markdown',
  // Shell actions on a listed entry, jailed the same way. Their own channels
  // rather than the markdown ones, whose extension whitelist silently rejects
  // every ordinary source file the tree now offers.
  EXPLORER_REVEAL: 'explorer:reveal',
  EXPLORER_OPEN_IN_APP: 'explorer:open-in-app',
  TERMINAL_RESOLVE_FILE_LINK: 'terminal:resolve-file-link',
  // OSC 7 cwd report from a terminal's own output (#378). Takes the RAW
  // payload: main parses and gates it, so the allow-list sits on the trusted
  // side. Answers the accepted Windows path, or null.
  EXPLORER_REPORT_OSC7: 'explorer:report-osc7',
  // Copying files dropped on the explorer into the folder it shows. The
  // renderer names the surface and a RELATIVE destination folder, and the files
  // as File objects the preload turns into paths; main owns the jail, the root,
  // the conflict rule and the progress. See main/explorer-transfer.ts.
  EXPLORER_TRANSFER_START: 'explorer:transfer-start',
  EXPLORER_TRANSFER_CANCEL: 'explorer:transfer-cancel',
  EXPLORER_TRANSFER_RESOLVE: 'explorer:transfer-resolve',
  // Dragging an entry OUT of the tree: one-way, from the window's dragstart. A local or WSL entry is handed
  // to the OS to drag from its own path; an ssh file is fetched into a private temp copy first (behind the
  // bar), and the drag that finds the copy ready goes out from it. See main/explorer-drag-out.ts.
  EXPLORER_DRAG_START: 'explorer:drag-start',
  // The button that started a drag was let go: a fetch that was waiting to start the drag when it arrived stops waiting.
  EXPLORER_DRAG_RELEASE: 'explorer:drag-release',
  // "Download to…" for an ssh file: main asks for the folder in the system's dialog, so the window names only the file.
  EXPLORER_DOWNLOAD: 'explorer:download',
  // main -> renderer, throttled, for the window that started the job.
  EXPLORER_TRANSFER_PROGRESS: 'explorer:transfer-progress',
  // The window shows this workspace now (a switch to it, or the window coming
  // back): main starts the persistent worker of its ssh target, or of its WSL distro when its
  // folder is on a WSL share, so the first click does not pay the start (exec-warm.ts).
  // One-way: a workspace id, and the folder when it is on a WSL share.
  WORKSPACE_WARM: 'workspace:warm',
  SSH_WORKSPACE_CLOSED: 'ssh:workspace-closed',
  // Orchestration (wmux-orchestrator plugin state broadcast)
  ORCHESTRATION_UPDATE: 'orchestration:update',
  ORCHESTRATION_CLEAR: 'orchestration:clear',
  // In-app release notes (issue #211). Distinct from the UPDATE_* family below:
  // that one answers "is there a newer version", this one answers "what changed",
  // including in the versions already installed.
  CHANGELOG_GET: 'changelog:get',
  // App update notification (GitHub releases polling — badge in the titlebar)
  UPDATE_AVAILABLE: 'update:available',
  UPDATE_GET_LATEST: 'update:get-latest',
  UPDATE_OPEN_RELEASE: 'update:open-release',
  // In-app download/install driven by the badge (issue #125). UPDATE_INSTALL
  // starts (or confirms) the flow; UPDATE_STATE streams checking → downloading
  // → ready back to the badge.
  UPDATE_INSTALL: 'update:install',
  UPDATE_GET_STATE: 'update:get-state',
  UPDATE_STATE: 'update:state',
  // Remote Console (#254). Settings-only: there is deliberately no pipe method
  // for any of the mutating ones — a credential is minted only by a human click
  // (I2). REMOTE_CONSOLE_STATE is a main → renderer push.
  REMOTE_CONSOLE_GET_STATE: 'remote-console:get-state',
  REMOTE_CONSOLE_SET_CONFIG: 'remote-console:set-config',
  REMOTE_CONSOLE_PAIR_START: 'remote-console:pair-start',
  REMOTE_CONSOLE_PAIR_CANCEL: 'remote-console:pair-cancel',
  REMOTE_CONSOLE_REVOKE: 'remote-console:revoke',
  REMOTE_CONSOLE_REVOKE_ALL: 'remote-console:revoke-all',
  REMOTE_CONSOLE_RENAME: 'remote-console:rename-device',
  REMOTE_CONSOLE_DISMISS_ORIGIN: 'remote-console:dismiss-rejected-origin',
  REMOTE_CONSOLE_STATE: 'remote-console:state',
  // Terminal snapshot / modes queries, sent on the SAME webContents that
  // receives the surface's PTY_DATA so the snapshot is ordered against it.
  REMOTE_RENDERER_REQUEST: 'remote-console:renderer-request',
  REMOTE_RENDERER_REPLY: 'remote-console:renderer-reply',
  // Git worktree
  GIT_WORKTREE_CREATE: 'git-worktree:create',
  GIT_WORKTREE_REMOVE: 'git-worktree:remove',
  GIT_WORKTREE_PROBE: 'git-worktree:probe',
  GIT_WORKTREE_INSPECT: 'git-worktree:inspect',
} as const;

/**
 * What UPDATE_INSTALL answers — one declaration for all three sides of that
 * channel, because it had already drifted: main learned to return `url` and the
 * preload bridge still declared `{ handled, reason }`, so the only thing a
 * typed renderer could see the release page through was its own local copy of
 * this shape. A consumer that trusted the bridge's type would have dropped the
 * fallback URL silently.
 *
 * `handled: false` is the caller's cue to open the release page itself; `url`
 * is set when main knows which one, since the renderer's cached release info
 * comes from the notify-only poller and may not have arrived yet.
 */
export interface UpdateTriggerResult {
  handled: boolean;
  reason?: string;
  url?: string;
}

export type NotificationSoundPickResult =
  | { canceled: true }
  | { error: 'unsupported_type' | 'unreadable' | 'too_large' }
  | { dataUrl: string; extension: string; name: string };

// ─── Orchestration state (wmux-orchestrator plugin) ────────────────────────
// Mirrors the shape written by the plugin into {TMPDIR}/wmux-orch-*/state.json.

export type OrchAgentStatus = 'pending' | 'running' | 'exited' | 'failed';
export type OrchWaveStatus = 'pending' | 'running' | 'complete' | 'failed';
export type OrchRunStatus = 'pending' | 'running' | 'complete' | 'failed';

export interface OrchestrationAgent {
  id: string;
  label: string;
  group?: string | null;
  subtask?: string;
  files?: string[];
  excludeFiles?: string[];
  paneId?: string | null;
  surfaceId?: string | null;
  status: OrchAgentStatus;
  exitCode?: number | null;
  toolUses?: number;
  resultFile?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  lastTool?: string;
}

export interface OrchestrationWave {
  index: number;
  status: OrchWaveStatus;
  blockedBy?: number[];
  agents: OrchestrationAgent[];
}

export interface OrchestrationReviewer {
  status: OrchRunStatus;
  agentId?: string | null;
  reportFile?: string;
}

export interface OrchestrationState {
  id: string;
  task: string;
  status: OrchRunStatus;
  startedAt: string;
  finishedAt?: string;
  cwd?: string;
  workspaceId?: string | null;
  dashboardSurfaceId?: string | null;
  useWorktrees?: boolean;
  waves: OrchestrationWave[];
  reviewer?: OrchestrationReviewer;
  // Client-side only — populated by the watcher so the renderer knows where to dismiss from.
  _orchDir?: string;
}

/**
 * The engine a surface actually runs on. Never trust the raw field: it is
 * persisted to a user-editable session file, and every unknown value must
 * degrade to `web` — the engine that needs no external binary and so can
 * always be rendered.
 */
export function engineOf(surface: { type: SurfaceType; browserEngine?: BrowserEngine }): BrowserEngine {
  if (surface.type !== 'browser') return 'web';
  return surface.browserEngine === 'agent' ? 'agent' : 'web';
}

/**
 * The password that opens wmux (issue #473). Owned by main's app-lock.ts; a
 * renderer only ever holds the last state it was told.
 */
export interface AppLockState {
  /** A password is set, so wmux starts locked and can be locked. */
  configured: boolean;
  locked: boolean;
}

export type AppLockError =
  | 'wrong_password'
  /** Too many wrong passwords: `retryAfterMs` says how long to wait. */
  | 'throttled'
  | 'too_short'
  | 'too_long'
  | 'not_configured'
  /** The password file could not be written or removed. */
  | 'failed';

export interface AppLockResult {
  ok: boolean;
  error?: AppLockError;
  /** After a wrong password, or with `throttled`: the wait before the next attempt counts. */
  retryAfterMs?: number;
  state: AppLockState;
}

/** Keep Windows awake (issue #363). Owned and persisted by main's awake-manager.ts. */
export type KeepAwakeMode = 'smart' | 'always' | 'off';

export interface KeepAwakeState {
  mode: KeepAwakeMode;
  isActive: boolean;
  preventDisplaySleep: boolean;
  blockerType: 'prevent-app-suspension' | 'prevent-display-sleep';
}

// ─── Agent skills and MCP servers, read-only (#492) ─────────────────────────
// See src/main/agent-inventory.ts. Names, descriptions, scopes and a transport
// word only: never a command, argument, env var, header or URL.
export interface InventorySkill {
  name: string;
  description: string;
  /** `claude`: Claude Code's own folders. `agents`: the Agent Skills layout Codex reads. */
  agent: 'claude' | 'agents';
  scope: 'user' | 'project';
}

export interface InventoryMcpServer {
  name: string;
  agent: 'claude' | 'codex';
  /** Claude Code's scopes: user (~/.claude.json), local (its project entry), project (.mcp.json). */
  scope: 'user' | 'local' | 'project';
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  /** False for a server the agent's own settings turn off. */
  enabled: boolean;
}

export interface AgentInventory {
  /** The workspace folder the project entries were read for, or null for user-level only. */
  projectRoot: string | null;
  skills: InventorySkill[];
  mcpServers: InventoryMcpServer[];
}
