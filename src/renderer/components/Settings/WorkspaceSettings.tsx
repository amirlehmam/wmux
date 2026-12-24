import { useState } from 'react';
import { useStore } from '../../store';
import { useT } from '../../i18n';
import { getAllPaneIds, findLeaf, patchLeafPrimarySurface, MAX_WORKSPACE_PANES } from '../../store/split-utils';
import type { PaneId, WorkspaceLayout, KeepAwakeMode } from '../../../shared/types';
import { useKeepAwake } from '../../hooks/useKeepAwake';

/**
 * One editable startup-command line for a saved layout's pane.
 *
 * Extracted, along with PaneCommandGroup below, because the saved-layout editor
 * is three nested lists — layouts → panes → command lines — and the handlers on
 * the innermost input then sit five callbacks deep inside the component. Each
 * list level becoming its own component puts every callback back within one
 * level of something named.
 */
function PaneCommandRow({ value, removable, onChange, onBlur, onRemove }: {
  value: string;
  removable: boolean;
  onChange: (next: string) => void;
  onBlur: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  return (
    <div className="ql-profile__pane">
      <input
        className="settings-input ql-profile__commands"
        value={value}
        placeholder={t('settings.workspacePanel.paneCommandPlaceholder', 'Command to run on start (optional)')}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
      />
      {removable && (
        <button
          className="ql-profile__line-remove"
          onClick={onRemove}
          title={t('settings.workspacePanel.removeCommandLine', 'Remove this line')}
        >
          ×
        </button>
      )}
    </div>
  );
}

/** The command lines belonging to one pane of one saved layout. */
function PaneCommandGroup({
  paneNumber, commands, justSaved, onSetCommandAt, onConfirmSaved, onRemoveCommandAt, onAddLine,
}: {
  paneNumber: number;
  commands: string[];
  justSaved: boolean;
  onSetCommandAt: (index: number, value: string) => void;
  onConfirmSaved: () => void;
  onRemoveCommandAt: (index: number) => void;
  onAddLine: () => void;
}) {
  const t = useT();
  // Always at least one (empty) row so there's somewhere to type a first
  // command — but never more rows than commands that actually exist, and never
  // fewer: every row is real, editable data, not a summary of it.
  const rows = commands.length > 0 ? commands : [''];
  return (
    <div className="ql-profile__pane-group">
      <div className="ql-profile__pane-header">
        <span className="ql-profile__pane-label">
          {t('settings.workspacePanel.paneLabel', 'Pane {n}').replace('{n}', String(paneNumber))}
        </span>
        {justSaved && (
          <span className="ql-profile__saved">{t('settings.workspacePanel.overwritten', 'Saved ✓')}</span>
        )}
      </div>
      {rows.map((cmd, cmdIndex) => (
        <PaneCommandRow
          key={cmdIndex}
          value={cmd}
          removable={commands.length > 0}
          onChange={(next) => onSetCommandAt(cmdIndex, next)}
          onBlur={onConfirmSaved}
          onRemove={() => onRemoveCommandAt(cmdIndex)}
        />
      ))}
      <button className="ql-profile__add-line" onClick={onAddLine}>
        + {t('settings.workspacePanel.addCommandLine', 'Add line')}
      </button>
    </div>
  );
}

export default function WorkspaceSettings() {
  const t = useT();
  const {
    workspacePrefs, setWorkspacePrefs,
    savedLayouts, setSavedLayouts, requestLayoutSave, updateLayoutFromCurrent,
  } = useStore();
  // Keep-awake lives in main (issue #363), not in workspacePrefs.
  const keepAwake = useKeepAwake();
  // Which layout id was just overwritten, for a transient "Saved" confirmation
  // next to its button — unlike "+ Save as new preset", overwriting an
  // existing row changes data invisibly (the row itself doesn't change shape).
  const [justSavedId, setJustSavedId] = useState<string | null>(null);
  // The picker is a convenience on top of the text field, not a replacement for
  // it — what it returns is always an absolute path, and the field is also the
  // only way to express `~` or `%USERPROFILE%\dev`, which is what makes a
  // synced settings.json work on a second machine.
  const pickDefaultCwd = () => {
    void (async () => {
      const res = await window.wmux?.system?.pickFolder?.();
      if (!res || res.canceled || !res.path) return;
      setWorkspacePrefs({ defaultCwd: res.path });
    })();
  };
  // Keyed by `${layoutId}:${paneId}`, not paneId alone — saving the same
  // workspace as a preset twice keeps the live pane ids on both copies
  // (freezeSurfaceCwds doesn't remint them), so a bare paneId key would flash
  // "Saved" on the matching row in every such preset at once.
  const [justSavedPaneKey, setJustSavedPaneKey] = useState<string | null>(null);
  const confirmPaneSaved = (layoutId: string, paneId: PaneId) => {
    const key = `${layoutId}:${paneId}`;
    setJustSavedPaneKey(key);
    setTimeout(() => setJustSavedPaneKey((cur) => (cur === key ? null : cur)), 1400);
  };
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const renameLayout = (id: string, name: string) => {
    setSavedLayouts(savedLayouts.map((l) => (l.id === id ? { ...l, name } : l)));
  };
  const removeLayout = (id: string) => {
    setSavedLayouts(savedLayouts.filter((l) => l.id !== id));
    if (workspacePrefs.defaultLayoutId === id) setWorkspacePrefs({ defaultLayoutId: null });
  };
  const saveCurrent = () => {
    requestLayoutSave(
      t('settings.workspacePanel.newLayoutName', 'Layout {n}').replace('{n}', String(savedLayouts.length + 1)),
    );
  };
  const overwriteLayout = (id: string) => {
    if (!updateLayoutFromCurrent(id)) return;
    setJustSavedId(id);
    setTimeout(() => setJustSavedId((cur) => (cur === id ? null : cur)), 1800);
  };
  // Every command a pane carries is its own editable row — no row is ever
  // hidden behind a count badge. A pane captured from a live workspace can
  // have more than one startupCommand (Quick Launch profiles support a
  // multi-line list); showing only the first and silently preserving the
  // rest was implicit state a user editing "the command" had no way to see
  // or change. transform() reads the CURRENT array fresh each call so
  // add/remove/edit never race a stale closure.
  const transformPaneCommands = (layoutId: string, paneId: PaneId, transform: (commands: string[]) => string[]) => {
    setSavedLayouts(savedLayouts.map((l) => {
      if (l.id !== layoutId) return l;
      const current = findLeaf(l.splitTree, paneId)?.surfaces[0]?.startupCommands ?? [];
      return { ...l, splitTree: patchLeafPrimarySurface(l.splitTree, paneId, { startupCommands: transform(current) }) };
    }));
  };
  const setPaneCommandAt = (layoutId: string, paneId: PaneId, index: number, text: string) => {
    // text stored AS TYPED (not trimmed) — same reason as before: this fires
    // on every keystroke, and trimming here strips a just-typed trailing
    // space before the next render snaps the controlled input back.
    transformPaneCommands(layoutId, paneId, (cmds) => cmds.map((c, i) => (i === index ? text : c)));
  };
  const removePaneCommandAt = (layoutId: string, paneId: PaneId, index: number) => {
    transformPaneCommands(layoutId, paneId, (cmds) => cmds.filter((_, i) => i !== index));
  };
  const addPaneCommandLine = (layoutId: string, paneId: PaneId) => {
    transformPaneCommands(layoutId, paneId, (cmds) => [...cmds, '']);
  };

  return (
    <div className="settings-section">
      <h3 className="settings-section-title">{t('settings.workspacePanel.behaviourSection', 'Workspace Behaviour')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.newPlacement', 'New workspace placement')}</label>
        <select
          className="settings-select"
          value={workspacePrefs.newWorkspacePlacement}
          onChange={(e) =>
            setWorkspacePrefs({
              newWorkspacePlacement: e.target.value as 'afterCurrent' | 'top' | 'end',
            })
          }
        >
          <option value="afterCurrent">{t('settings.workspacePanel.placement.afterCurrent', 'After Current')}</option>
          <option value="top">{t('settings.workspacePanel.placement.top', 'Top')}</option>
          <option value="end">{t('settings.workspacePanel.placement.end', 'End')}</option>
        </select>
      </div>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.autoReorder', 'Auto-reorder on notification')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.autoReorderOnNotification}
          onChange={(e) => setWorkspacePrefs({ autoReorderOnNotification: e.target.checked })}
        />
      </div>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.showWelcomeScreen', 'Show welcome screen on startup')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.showWelcomeScreen}
          onChange={(e) => setWorkspacePrefs({ showWelcomeScreen: e.target.checked })}
        />
      </div>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.confirmClose', 'Confirm before closing a session')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.confirmWorkspaceClose}
          onChange={(e) => setWorkspacePrefs({ confirmWorkspaceClose: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.confirmCloseHint',
          "Ask before the × button, the context menu or Ctrl+Shift+W closes a session — a stray click can't take down agents that haven't saved their state yet. Closes from the CLI and agents never prompt.",
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.confirmAppClose', 'Confirm before closing wmux')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.confirmAppClose}
          onChange={(e) => setWorkspacePrefs({ confirmAppClose: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.confirmAppCloseHint',
          "Ask before the window's × button or Alt+F4 quits wmux — closing the window ends every terminal session in it, agents included. Updates, restarts and Windows shutdown never prompt.",
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.closeToTray', 'Close to tray')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.closeToTray}
          onChange={(e) => setWorkspacePrefs({ closeToTray: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.closeToTrayHint',
          "The window's × button or Alt+F4 hides the last wmux window to the system tray instead of quitting, so terminal sessions and agents keep running. Click the tray icon to bring it back; Quit wmux in its menu quits for real. Takes priority over the confirmation above.",
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label" htmlFor="session-snapshot-minutes">
          {t('settings.workspacePanel.sessionSnapshot', 'Snapshot sessions every')}
        </label>
        <select
          id="session-snapshot-minutes"
          className="settings-select"
          value={String(workspacePrefs.sessionSnapshotMinutes)}
          onChange={(e) => setWorkspacePrefs({ sessionSnapshotMinutes: Number(e.target.value) })}
        >
          <option value="0">{t('settings.workspacePanel.sessionSnapshotOff', 'Never')}</option>
          <option value="5">{t('settings.workspacePanel.sessionSnapshot5', '5 minutes')}</option>
          <option value="10">{t('settings.workspacePanel.sessionSnapshot10', '10 minutes')}</option>
          <option value="15">{t('settings.workspacePanel.sessionSnapshot15', '15 minutes')}</option>
          <option value="30">{t('settings.workspacePanel.sessionSnapshot30', '30 minutes')}</option>
          <option value="60">{t('settings.workspacePanel.sessionSnapshot60', '60 minutes')}</option>
        </select>
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.sessionSnapshotHint',
          'Keeps the last three layouts that were different, as "Auto-save …" entries under Load session — so a pane closed by mistake, or by an agent, can be brought back. Only a layout that actually changed uses a slot, so an idle machine keeps its history.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.restoreAsleep', 'Start only the active workspace')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.restoreAsleep}
          onChange={(e) => setWorkspacePrefs({ restoreAsleep: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.restoreAsleepHint',
          'When wmux opens, the other workspaces stay asleep in the sidebar, with no processes and almost no memory, until you click them. To put one to sleep yourself, right-click it: its processes stop, its layout stays, and an agent conversation is resumed on waking if its setting below is on.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.restoreClaudeSessions', 'Resume Claude Code sessions on restore')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.restoreClaudeSessions}
          onChange={(e) => setWorkspacePrefs({ restoreClaudeSessions: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.restoreClaudeSessionsHint',
          'When wmux restores a session, re-launch each terminal that was running Claude Code with `claude --resume`, in the directory it was in. Off by default: every such pane starts an agent at once. Panes whose conversation Claude no longer has are skipped, and a Claude you exited cleanly is not resumed.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.restoreCodexSessions', 'Resume Codex sessions on restore')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.restoreCodexSessions}
          onChange={(e) => setWorkspacePrefs({ restoreCodexSessions: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t('settings.workspacePanel.restoreCodexSessionsHint', 'Reopens the exact Codex conversation in each restored tab. Enable this, then launch codex in a new wmux terminal. Requires Node.js and the native Windows Codex CLI in PowerShell or Command Prompt. Sessions you exit normally are not reopened.')}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.restoreOpencodeSessions', 'Resume OpenCode sessions on restore')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.restoreOpencodeSessions}
          onChange={(e) => setWorkspacePrefs({ restoreOpencodeSessions: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t('settings.workspacePanel.restoreOpencodeSessionsHint', "Reopens each restored tab's OpenCode session with `opencode -s`, in the directory it was in. Needs the wmux OpenCode integration (the server plugin, or the TUI plugin installed with `wmux opencode-tui` for OpenCode 2). An OpenCode you quit normally is not reopened. If a session was deleted since, OpenCode starts a new one instead. OpenCode 2 on a remote or shared server is captured by the TUI plugin; re-run `wmux opencode-tui` in that environment after a wmux update.")}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.restoreAgySessions', 'Resume Antigravity CLI conversations on restore')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.restoreAgySessions}
          onChange={(e) => setWorkspacePrefs({ restoreAgySessions: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t('settings.workspacePanel.restoreAgySessionsHint', "Reopens each restored tab's agy conversation with `agy --conversation`, in the directory it was in. Needs the wmux agy plugin (Status hooks on) and Node.js. A conversation is captured when it starts, or at its first message once resumed. An agy you quit back to the shell prompt is not reopened.")}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.restoreQwenSessions', 'Resume Qwen Code sessions on restore')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.restoreQwenSessions}
          onChange={(e) => setWorkspacePrefs({ restoreQwenSessions: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t('settings.workspacePanel.restoreQwenSessionsHint', "Re-launches each restored tab that was running Qwen Code with `qwen --resume`, in the directory it was in. Needs the wmux Qwen hooks (Status hooks on) and Qwen Code 0.14 or later. Tabs whose session Qwen no longer has are skipped, and a Qwen you exited cleanly is not resumed.")}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.restoreOmpSessions', 'Resume omp sessions on restore')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.restoreOmpSessions}
          onChange={(e) => setWorkspacePrefs({ restoreOmpSessions: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t('settings.workspacePanel.restoreOmpSessionsHint', "Reopens each restored tab's exact omp session with `omp --resume <path>`, in the directory it was in. Needs the wmux omp extension (Status hooks on). An omp session you quit normally is not reopened. If a session file was deleted since, the pane skips resume safely without creating a new session.")}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.restorePiSessions', 'Resume pi sessions on restore')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.restorePiSessions}
          onChange={(e) => setWorkspacePrefs({ restorePiSessions: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t('settings.workspacePanel.restorePiSessionsHint', "Reopens each restored tab's exact pi session with `pi --session <path>`, in the directory it was in. Needs the wmux pi extension (Status hooks on). A session is recorded once pi has written it (after its first reply). A pi you quit is not reopened; switching sessions with /new, /resume or /fork records the new one. Tabs whose session file is gone or empty are skipped rather than opened as a new session.")}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.detectAgentScreens', 'Read agent screens to infer state')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.detectAgentScreens}
          onChange={(e) => setWorkspacePrefs({ detectAgentScreens: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.detectAgentScreensHint',
          'For agents that do not report state themselves (Codex, Gemini, Aider…), match their on-screen UI against bundled rules to tell blocked from working. Runs entirely on this machine and never overrides what an agent declares — it only refines a declared idle into a question still on screen, and panes whose agent reports working or blocked are not read at all. Override the rules in %APPDATA%\\wmux\\agent-detection, and use `wmux detect explain` to see which rule fired.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.explorerOpenByDefault', 'Show the file explorer by default')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.explorerOpenByDefault}
          onChange={(e) => setWorkspacePrefs({ explorerOpenByDefault: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.explorerOpenByDefaultHint',
          'Opens the file explorer on the right of every workspace, with live +/- line counts per file and the files your agent is editing. Works in any folder: a git repo is compared to its last commit, any other folder to how it looked when the panel opened. Closing it in a workspace keeps it closed there; turn this off to hide it everywhere. A workspace whose terminals have not reported a folder yet does not open it.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.autoOpenDiff', 'Auto-open diff tab on agent edits')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={workspacePrefs.autoOpenDiffTab}
          onChange={(e) => setWorkspacePrefs({ autoOpenDiffTab: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.autoOpenDiffHint',
          'When an agent edits or writes files, wmux pops a diff tab in the bottom pane. Turn this off to stop it appearing.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.keepAwakeMode', 'Keep computer awake')}</label>
        <select
          className="settings-select"
          value={keepAwake.state.mode}
          onChange={(e) => keepAwake.setMode(e.target.value as KeepAwakeMode)}
        >
          <option value="smart">{t('settings.workspacePanel.keepAwakeSmart', 'Smart (when agents are working)')}</option>
          <option value="always">{t('settings.workspacePanel.keepAwakeAlways', 'Always (keep awake while wmux is open)')}</option>
          <option value="off">{t('settings.workspacePanel.keepAwakeOff', 'Off (system defaults)')}</option>
        </select>
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.keepAwakeHint',
          'Prevents Windows from sleeping while coding agents are working. Smart mode only engages for agents that report a working state through hooks — Claude Code, Qwen Code, Grok, the OpenCode plugin, or `wmux report-agent` — and releases it when they are idle or waiting on you. A working claim not renewed for 15 minutes stops counting.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.preventDisplaySleep', 'Keep display awake')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={keepAwake.state.preventDisplaySleep}
          onChange={(e) => keepAwake.setPreventDisplaySleep(e.target.checked)}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.preventDisplaySleepHint',
          'Also keep screens awake to prevent Windows lock screen or display timeout. When disabled (default), system sleep is prevented while screens may turn off.',
        )}
      </p>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.workspacePanel.shellSection', 'Shell')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.defaultShell', 'Default shell')}</label>
        <select
          className="settings-select"
          value={workspacePrefs.defaultShell}
          onChange={(e) => setWorkspacePrefs({ defaultShell: e.target.value })}
        >
          <option value="">{t('settings.workspacePanel.shell.systemDefault', 'System default')}</option>
          <option value="powershell.exe">PowerShell</option>
          <option value="pwsh.exe">PowerShell Core</option>
          <option value="cmd.exe">Command Prompt</option>
          <option value="bash.exe">Git Bash</option>
          <option value="wsl.exe">WSL</option>
        </select>
      </div>

      <div className="settings-row">
        <label className="settings-label">{t('settings.workspacePanel.defaultCwd', 'Starting directory')}</label>
        <input
          type="text"
          className="settings-input"
          value={workspacePrefs.defaultCwd}
          onChange={(e) => setWorkspacePrefs({ defaultCwd: e.target.value })}
          placeholder={t('settings.workspacePanel.defaultCwdPlaceholder', 'Current directory (e.g. ~\\projects)')}
          spellCheck={false}
        />
        <button className="settings-button" onClick={pickDefaultCwd}>
          {t('settings.workspacePanel.browse', 'Browse…')}
        </button>
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.defaultCwdHint',
          'Where a new terminal opens when nothing else decides. Splits, "Open in wmux", --cwd and restored sessions keep their own directory. ~ and %VARIABLES% are expanded; leave empty to keep the old behaviour.',
        )}
      </p>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.workspacePanel.newWorkspaceSection', 'New Workspace')}</h3>
      <p className="settings-hint settings-hint--lead">
        {t(
          'settings.workspacePanel.newWorkspaceHint',
          'What a new workspace opens with — the sidebar "+", Ctrl+N, first launch and wmux new-workspace all use this. A saved layout marked Default below wins over it.',
        )}
      </p>
      <div className="settings-row">
        <label className="settings-label" htmlFor="new-ws-panes">
          {t('settings.workspacePanel.panes', 'Terminal panes')}
        </label>
        <input
          id="new-ws-panes"
          type="number"
          min={1}
          max={MAX_WORKSPACE_PANES}
          className="settings-input settings-input--number"
          value={workspacePrefs.newWorkspacePanes}
          onChange={(e) => {
            // Clamped on the way in, not on the way out: an out-of-range value
            // that reaches the store spawns that many shells on the next new
            // workspace, and `<input type=number>` does not enforce min/max on
            // typed text.
            const n = Math.min(Math.max(Math.round(Number(e.target.value)) || 1, 1), MAX_WORKSPACE_PANES);
            setWorkspacePrefs({ newWorkspacePanes: n });
          }}
        />
      </div>
      <div className="settings-row">
        <label className="settings-label" htmlFor="new-ws-layout">
          {t('settings.workspacePanel.layout', 'Arrangement')}
        </label>
        <select
          id="new-ws-layout"
          className="settings-select"
          value={workspacePrefs.newWorkspaceLayout}
          onChange={(e) => setWorkspacePrefs({ newWorkspaceLayout: e.target.value as WorkspaceLayout })}
          disabled={workspacePrefs.newWorkspacePanes <= 1}
        >
          <option value="grid">{t('settings.workspacePanel.layoutGrid', 'Grid (balanced rows)')}</option>
          <option value="columns">{t('settings.workspacePanel.layoutColumns', 'Columns (side by side)')}</option>
          <option value="rows">{t('settings.workspacePanel.layoutRows', 'Rows (stacked)')}</option>
          <option value="left">{t('settings.workspacePanel.layoutLeft', 'Main pane left, rest stacked right')}</option>
          <option value="down">{t('settings.workspacePanel.layoutDown', 'Main pane top, rest across the bottom')}</option>
        </select>
      </div>
      <p className="settings-hint">
        {t(
          'settings.workspacePanel.layoutHint',
          'Also settable in ~/.wmux/config.toml under [workspace]. With one pane there is nothing to arrange.',
        )}
      </p>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.workspacePanel.layoutsSection', 'Saved Layouts')}</h3>
      <p className="settings-hint settings-hint--lead">
        {t(
          'settings.workspacePanel.layoutsHint',
          'Arrange panes the way you like in a workspace — geometry, plus whatever shell or command each pane is already running — then save that arrangement here.',
        )}
      </p>

      {savedLayouts.length === 0 && (
        <p className="settings-hint">
          {t(
            'settings.workspacePanel.noLayoutsYet',
            'No saved layouts yet — every new workspace uses the pane count and arrangement set above. Save one here to also fix each pane\'s shell, directory and startup commands.',
          )}
        </p>
      )}

      {savedLayouts.map((layout) => {
        const panes = getAllPaneIds(layout.splitTree).map((paneId, i) => ({
          paneId,
          index: i,
          leaf: findLeaf(layout.splitTree, paneId),
        }));
        return (
          <div key={layout.id} className="ql-profile">
            <div className="ql-profile__head">
              <input
                className="settings-input ql-profile__name"
                value={layout.name}
                placeholder={t('settings.quickLaunch.namePlaceholder', 'Name')}
                onChange={(e) => renameLayout(layout.id, e.target.value)}
              />
              <label className="ql-profile__checkbox-label">
                <input
                  type="checkbox"
                  checked={workspacePrefs.defaultLayoutId === layout.id}
                  onChange={(e) => setWorkspacePrefs({ defaultLayoutId: e.target.checked ? layout.id : null })}
                />
                {t('settings.workspacePanel.setDefault', 'Default')}
              </label>
              <button className="settings-button" onClick={() => overwriteLayout(layout.id)}>
                {t('settings.workspacePanel.overwriteLayout', 'Set to Current Layout')}
              </button>
              {justSavedId === layout.id && (
                <span className="ql-profile__saved">{t('settings.workspacePanel.overwritten', 'Saved ✓')}</span>
              )}
              <button className="settings-button settings-button--danger" onClick={() => removeLayout(layout.id)}>
                {t('settings.quickLaunch.remove', 'Remove')}
              </button>
            </div>

            {panes.length > 0 && (
              <button className="ql-profile__toggle" onClick={() => toggleExpanded(layout.id)}>
                {expandedIds.has(layout.id) ? '▾' : '▸'} {t('settings.workspacePanel.startupCommandsToggle', 'Startup commands')}
              </button>
            )}

            {expandedIds.has(layout.id) && panes.length > 0 && (
              <div className="ql-profile__fields">
                {panes.map(({ paneId, index, leaf }) => (
                  <PaneCommandGroup
                    key={paneId}
                    paneNumber={index + 1}
                    commands={leaf?.surfaces[0]?.startupCommands ?? []}
                    justSaved={justSavedPaneKey === `${layout.id}:${paneId}`}
                    onSetCommandAt={(i, value) => setPaneCommandAt(layout.id, paneId, i, value)}
                    onConfirmSaved={() => confirmPaneSaved(layout.id, paneId)}
                    onRemoveCommandAt={(i) => removePaneCommandAt(layout.id, paneId, i)}
                    onAddLine={() => addPaneCommandLine(layout.id, paneId)}
                  />
                ))}
              </div>
            )}
          </div>
        );
      })}

      <div className="settings-row">
        <button className="settings-button" onClick={saveCurrent}>
          {t('settings.workspacePanel.saveCurrentLayout', '+ Save current layout as preset')}
        </button>
        {workspacePrefs.defaultLayoutId !== null && (
          <button className="settings-button" onClick={() => setWorkspacePrefs({ defaultLayoutId: null })}>
            {t('settings.workspacePanel.restoreAppDefault', 'Restore app default')}
          </button>
        )}
      </div>
    </div>
  );
}
