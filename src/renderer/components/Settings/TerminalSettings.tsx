import { useEffect, useState } from 'react';
import { useStore } from '../../store';
import { useT } from '../../i18n';
import { UserColorScheme } from '../../store/settings-slice';
import { backdropCaps } from '../../utils/backdrop-caps';
import { normalizeTouchPanGain, TOUCH_PAN_GAIN_MAX, TOUCH_PAN_GAIN_MIN } from '../../utils/wheel-forward';
import { normalizeBellStyle } from '../../utils/terminal-bell';
import { normalizeRightClickMode } from '../../utils/terminal-right-click';
import type { ThemeConfig } from '../../../shared/types';
import { useTerminalHistoryState } from '../../hooks/useTerminalHistoryState';
import { terminalHistoryWarning, terminalHistoryWarningText } from '../../utils/terminal-history-feedback';

/** First family of a CSS font stack, unquoted — used to match the picker. */
function firstFamily(stack: string): string {
  const first = (stack || '').split(',')[0].trim();
  return first.replace(/^['"]/, '').replace(/['"]$/, '');
}

/** Quote a family name for CSS if it needs it (spaces etc.). */
function cssFamily(name: string): string {
  return /^[A-Za-z][A-Za-z0-9-]*$/.test(name) ? name : `'${name}'`;
}

/**
 * Whether an import is already running. Module scope on purpose — see runImport.
 */
let importInFlight = false;

export default function TerminalSettings() {
  const t = useT();
  const { terminalPrefs, setTerminalPrefs } = useStore();
  const history = useTerminalHistoryState();
  const historyWarning = terminalHistoryWarning(history.error);
  const setAppearancePrefs = useStore((s) => s.setAppearancePrefs);
  const [themes, setThemes] = useState<string[]>(['Monokai']);
  const [newSchemeName, setNewSchemeName] = useState('');
  // Installed font families for the picker (issue #89) — enumerated by the
  // main process from the Windows font registry, so users don't have to guess
  // what to type into the free-text stack field.
  const [systemFonts, setSystemFonts] = useState<string[]>([]);

  // Load the list of bundled themes from the main process on mount so the
  // dropdown reflects actual files in resources/themes/ rather than a stub.
  useEffect(() => {
    (window as any).wmux?.config?.getThemeList?.().then((list: string[]) => {
      if (Array.isArray(list) && list.length > 0) setThemes(list);
    });
    (window as any).wmux?.system?.getFonts?.().then((list: string[]) => {
      if (Array.isArray(list)) setSystemFonts(list);
    }).catch(() => { /* picker simply stays hidden */ });
  }, []);

  const currentFamily = firstFamily(terminalPrefs.fontFamily);
  const pickerValue = systemFonts.includes(currentFamily) ? currentFamily : '';

  const userSchemeNames = Object.keys(terminalPrefs.userColorSchemes || {});
  const allSchemes = Array.from(new Set([...themes, ...userSchemeNames])).sort((a, b) => a.localeCompare(b));

  const addUserScheme = () => {
    const name = newSchemeName.trim();
    if (!name) return;
    setTerminalPrefs({
      userColorSchemes: {
        ...terminalPrefs.userColorSchemes,
        [name]: { background: '#1e1e1e', foreground: '#dddddd', cursor: '#ffffff' },
      },
    });
    setNewSchemeName('');
  };

  const updateUserScheme = (name: string, patch: Partial<UserColorScheme>) => {
    setTerminalPrefs({
      userColorSchemes: {
        ...terminalPrefs.userColorSchemes,
        [name]: { ...terminalPrefs.userColorSchemes[name], ...patch },
      },
    });
  };

  const removeUserScheme = (name: string) => {
    const next = { ...terminalPrefs.userColorSchemes };
    delete next[name];
    setTerminalPrefs({ userColorSchemes: next });
  };

  // ── Import an existing terminal's config ───────────────────────────────────
  // Both parsers have existed in the main process since config-loader.ts was
  // written, wired through preload and IPC, with nothing in the UI ever calling
  // them — which is also why the `background-opacity` they parse was never
  // applied to anything. These two buttons are the missing end of that path.
  // One click writes seven settings across two slices, one of which asks for a
  // restart — a lot to land on someone who was aiming at the button beside it,
  // and not recoverable by hand once their old font size is gone. So each
  // import parks the exact keys it is about to overwrite and offers them back.
  //
  // Both live in the store, not in this component: it unmounts on a tab switch,
  // and the tab an import sends you to is General, to see the transparency it
  // just turned on. See ImportUndo in settings-slice for why it is not
  // persisted beyond the session.
  const importStatus = useStore((s) => s.importStatus);
  const importUndo = useStore((s) => s.importUndo);
  const setImportStatus = useStore((s) => s.setImportStatus);
  const setImportUndo = useStore((s) => s.setImportUndo);

  const [importing, setImporting] = useState(false);

  const undoImport = () => {
    if (!importUndo) return;
    setTerminalPrefs(importUndo.terminal);
    // Putting windowTransparency back re-runs useWindowTransparency, which
    // re-derives the restart flag from the window itself — so undoing an
    // import that turned transparency on also clears the restart banner it
    // raised, provided the window was never rebuilt in between.
    setAppearancePrefs(importUndo.appearance);
    setImportUndo(null);
    setImportStatus(t('settings.terminalPanel.importReverted', 'Import reverted.'));
  };

  // Both buttons call this unawaited, and each snapshot is taken after its own
  // await resolves — so two imports in flight at once would each read prefs the
  // other had not written yet, and whichever committed last would silently drop
  // the other's scheme. Not the state flag: two clicks in the same tick both
  // read a value that has not re-rendered yet. Not a ref either — this panel
  // unmounts on a tab switch, taking a ref with it, so clicking Import, hopping
  // to General and back would arm a fresh guard while the first import was
  // still in flight. The guard has to outlive the component the same way the
  // undo snapshot does.
  const runImport = async (source: 'wt' | 'ghostty') => {
    if (importInFlight) return;
    importInFlight = true;
    setImporting(true);
    try {
      await doImport(source);
    } finally {
      importInFlight = false;
      setImporting(false);
    }
  };

  const doImport = async (source: 'wt' | 'ghostty') => {
    const config = (window as any).wmux?.config;
    const theme: ThemeConfig | null = source === 'ghostty'
      ? await config?.importGhostty?.()
      : await config?.importWindowsTerminal?.();

    // Null is the parsers' "no config file at the expected path", not an error.
    if (!theme) {
      // Nothing was written, so an undo armed by an earlier import still holds.
      setImportStatus(t('settings.terminalPanel.importNotFound', 'No config found to import.'));
      return;
    }

    const name = theme.name || (source === 'ghostty' ? 'Ghostty' : 'Windows Terminal');

    // Read through the store rather than the render closure: the await above
    // means this handler can outlive the render that created it.
    const prevTerminal = useStore.getState().terminalPrefs;
    const prevAppearance = useStore.getState().appearancePrefs;
    setTerminalPrefs({
      userColorSchemes: {
        ...prevTerminal.userColorSchemes,
        [name]: {
          background: theme.background,
          foreground: theme.foreground,
          cursor: theme.cursor,
          cursorText: theme.cursorText,
          selectionBackground: theme.selectionBackground,
          selectionForeground: theme.selectionForeground,
          palette: theme.palette,
        },
      },
      theme: name,
      ...(theme.fontFamily ? { fontFamily: cssFamily(theme.fontFamily) } : {}),
      ...(theme.fontSize ? { fontSize: theme.fontSize } : {}),
    });

    // The imported opacity only means something if there is a backdrop behind
    // the terminal, and the source terminals both mean "let the desktop show
    // through" by it. So turning it on is part of honouring the import — set
    // the number alone and it would silently do nothing, which is the exact bug
    // this path had in the first place.
    const pct = Math.round(Math.max(0, Math.min(1, theme.backgroundOpacity ?? 1)) * 100);
    let note = '';
    if (pct < 100) {
      // Plain alpha is what both source terminals mean by opacity, and it
      // needs only DWM — so this is gated on `transparency`, not `materials`.
      const supported = (await backdropCaps()).transparency;
      setAppearancePrefs({
        terminalBgOpacity: pct,
        ...(supported ? { windowTransparency: true, windowMaterial: 'clear' } : {}),
      });
      note = supported
        ? ` · ${pct}% ${t('settings.terminalPanel.importRestart', '(restart to apply transparency)')}`
        : ` · ${pct}%`;
    }

    // Armed here rather than before the writes, because the label it carries
    // is only complete once the opacity branch above has run.
    setImportStatus(null);
    setImportUndo({
      // The whole userColorSchemes map, not just the imported key: the source
      // may name a scheme the user already had, and this silently replaces it.
      terminal: {
        userColorSchemes: prevTerminal.userColorSchemes,
        theme: prevTerminal.theme,
        fontFamily: prevTerminal.fontFamily,
        fontSize: prevTerminal.fontSize,
      },
      appearance: {
        terminalBgOpacity: prevAppearance.terminalBgOpacity,
        windowTransparency: prevAppearance.windowTransparency,
        windowMaterial: prevAppearance.windowMaterial,
      },
      label: `${t('settings.terminalPanel.imported', 'Imported')} ${name}${note}`,
    });
  };

  return (
    <div className="settings-section">
      <h3 className="settings-section-title">{t('settings.terminalPanel.font', 'Font')}</h3>

      {systemFonts.length > 0 && (
        <div className="settings-row">
          <label className="settings-label">{t('settings.terminalPanel.font', 'Font')}</label>
          <select
            className="settings-select"
            value={pickerValue}
            onChange={(e) => {
              const name = e.target.value;
              if (name) setTerminalPrefs({ fontFamily: `${cssFamily(name)}, Consolas, monospace` });
            }}
          >
            <option value="">{pickerValue
              ? t('settings.terminalPanel.customStack', 'Custom stack…')
              : t('settings.terminalPanel.pickInstalledFont', 'Pick an installed font ({count})…').replace('{count}', String(systemFonts.length))}</option>
            {systemFonts.map((f) => (
              <option key={f} value={f}>{f}</option>
            ))}
          </select>
        </div>
      )}

      <div className="settings-row">
        <label className="settings-label">{t('settings.terminalPanel.fontStackAdvanced', 'Font stack (advanced)')}</label>
        <input
          type="text"
          className="settings-input"
          value={terminalPrefs.fontFamily}
          onChange={(e) => setTerminalPrefs({ fontFamily: e.target.value })}
          placeholder={t('settings.terminalPanel.fontStackPlaceholder', 'e.g. Consolas, Menlo, monospace')}
        />
      </div>

      {/* Live preview in the selected font, so a pick is verifiable at a glance */}
      <div className="settings-row">
        <div
          style={{
            width: '100%',
            padding: '6px 10px',
            borderRadius: 4,
            border: '1px solid rgba(128,128,128,0.25)',
            fontFamily: terminalPrefs.fontFamily || 'monospace',
            fontSize: terminalPrefs.fontSize || 13,
            opacity: 0.9,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
          }}
        >
          {currentFamily || 'monospace'} — 0O 1lI {'{}'} =&gt; -&gt; :: 42
        </div>
      </div>

      <div className="settings-row">
        <label className="settings-label">{t('settings.terminalPanel.fontSize', 'Font size')}</label>
        <input
          type="number"
          className="settings-input settings-input--narrow"
          value={terminalPrefs.fontSize}
          min={8}
          max={72}
          onChange={(e) => setTerminalPrefs({ fontSize: Number(e.target.value) })}
        />
      </div>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.terminalPanel.colorSchemeSection', 'Color scheme')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.terminalPanel.defaultScheme', 'Default scheme')}</label>
        <div className="settings-theme-row">
          <select
            className="settings-select"
            value={terminalPrefs.theme}
            onChange={(e) => setTerminalPrefs({ theme: e.target.value })}
          >
            {allSchemes.map((scheme) => (
              <option key={scheme} value={scheme}>{scheme}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="settings-row" style={{ opacity: 0.7, fontSize: '12px' }}>
        {t('settings.terminalPanel.schemeHintPart1', 'Applied to new panes. Override per pane via ')}<code>wmux split --color-scheme NAME</code>{t('settings.terminalPanel.schemeHintPart2', ' or ')}<code>wmux set-color-scheme NAME</code>{t('settings.terminalPanel.schemeHintPart3', '.')}
      </div>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.terminalPanel.importSection', 'Import')}</h3>
      <div className="settings-row" style={{ opacity: 0.7, fontSize: '12px' }}>
        {t('settings.terminalPanel.importHint', 'Bring colors, font and background opacity across from a terminal you already have set up. Saved as a custom scheme and selected.')}
      </div>
      <div className="settings-row">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="settings-btn settings-btn--secondary" disabled={importing} onClick={() => runImport('wt')}>
            {t('settings.terminalPanel.importWt', 'From Windows Terminal')}
          </button>
          <button className="settings-btn settings-btn--secondary" disabled={importing} onClick={() => runImport('ghostty')}>
            {t('settings.terminalPanel.importGhostty', 'From Ghostty')}
          </button>
        </div>
      </div>
      {importStatus && (
        <div className="settings-row" style={{ opacity: 0.7, fontSize: '12px' }}>{importStatus}</div>
      )}
      {importUndo && (
        <div className="settings-row" style={{ opacity: 0.7, fontSize: '12px', display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>{importUndo.label}</span>
          <button className="settings-btn settings-btn--secondary" onClick={undoImport}>
            {t('settings.terminalPanel.importUndo', 'Undo')}
          </button>
        </div>
      )}

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.terminalPanel.customSchemesSection', 'Custom schemes')}</h3>
      <div className="settings-row" style={{ opacity: 0.7, fontSize: '12px' }}>
        {t('settings.terminalPanel.customSchemesHint', 'Define named overrides (dev / staging / prod). Only the fields you set are overridden; the rest fall back to the bundled base theme.')}
      </div>

      {userSchemeNames.map((name) => {
        const scheme = terminalPrefs.userColorSchemes[name];
        return (
          <div key={name} className="settings-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong>{name}</strong>
              <button className="settings-btn settings-btn--secondary" onClick={() => removeUserScheme(name)}>{t('settings.terminalPanel.remove', 'Remove')}</button>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                {t('settings.terminalPanel.bg', 'bg')}
                <input type="color" value={scheme.background || '#1e1e1e'}
                  onChange={(e) => updateUserScheme(name, { background: e.target.value })} />
              </label>
              <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                {t('settings.terminalPanel.fg', 'fg')}
                <input type="color" value={scheme.foreground || '#dddddd'}
                  onChange={(e) => updateUserScheme(name, { foreground: e.target.value })} />
              </label>
              <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                {t('settings.terminalPanel.cursorAbbr', 'cursor')}
                <input type="color" value={scheme.cursor || '#ffffff'}
                  onChange={(e) => updateUserScheme(name, { cursor: e.target.value })} />
              </label>
            </div>
          </div>
        );
      })}

      <div className="settings-row">
        <input
          type="text"
          className="settings-input"
          placeholder={t('settings.terminalPanel.newSchemeNamePlaceholder', 'new scheme name (e.g. prod)')}
          value={newSchemeName}
          onChange={(e) => setNewSchemeName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') addUserScheme(); }}
        />
        <button className="settings-btn settings-btn--secondary" onClick={addUserScheme}>{t('settings.terminalPanel.addScheme', 'Add scheme')}</button>
      </div>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.terminalPanel.cursorSection', 'Cursor')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.terminalPanel.cursorStyle', 'Cursor style')}</label>
        <select
          className="settings-select"
          value={terminalPrefs.cursorStyle}
          onChange={(e) =>
            setTerminalPrefs({ cursorStyle: e.target.value as 'block' | 'underline' | 'bar' })
          }
        >
          <option value="block">{t('settings.terminalPanel.cursorStyle.block', 'Block')}</option>
          <option value="underline">{t('settings.terminalPanel.cursorStyle.underline', 'Underline')}</option>
          <option value="bar">{t('settings.terminalPanel.cursorStyle.bar', 'Bar')}</option>
        </select>
      </div>

      <div className="settings-row">
        <label className="settings-label">{t('settings.terminalPanel.cursorBlink', 'Cursor blink')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={terminalPrefs.cursorBlink}
          onChange={(e) => setTerminalPrefs({ cursorBlink: e.target.checked })}
        />
      </div>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.terminalPanel.tabsSection', 'Tabs')}</h3>

      <div className="settings-row">
        <label className="settings-label">
          {t('settings.terminalPanel.oscTitleTabs', 'Use the window title as the tab label')}
        </label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={terminalPrefs.oscTitleTabs}
          onChange={(e) => setTerminalPrefs({ oscTitleTabs: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.terminalPanel.oscTitleTabsHint',
          'Label a terminal tab with the window title its program sets — Claude Code announces the conversation title this way. A tab you renamed yourself always keeps its name. Turn this off if your shell sets the title to its full path.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">
          {t('settings.terminalPanel.oscTitleWorkspaces', 'Use the window title as the workspace name')}
        </label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={terminalPrefs.oscTitleWorkspaces}
          onChange={(e) => setTerminalPrefs({ oscTitleWorkspaces: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.terminalPanel.oscTitleWorkspacesHint',
          'Name a workspace after the window title of its first terminal that sets one, until you rename it. A name you gave a workspace, or one given with --title, never changes.',
        )}
      </p>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.terminalPanel.bellSection', 'Bell')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.terminalPanel.bellStyle', 'Terminal bell')}</label>
        <select
          className="settings-select"
          value={terminalPrefs.bellStyle}
          onChange={(e) => setTerminalPrefs({ bellStyle: normalizeBellStyle(e.target.value) })}
        >
          <option value="visual">{t('settings.terminalPanel.bellStyle.visual', 'Flash the pane')}</option>
          <option value="audible">{t('settings.terminalPanel.bellStyle.audible', 'Soft beep')}</option>
          <option value="none">{t('settings.terminalPanel.bellStyle.none', 'Silent')}</option>
        </select>
      </div>
      <p className="settings-hint">
        {t(
          'settings.terminalPanel.bellStyleHint',
          'What a bell does in a pane you can see — shells ring it on Backspace at an empty prompt or a Tab with no match. A bell in a background tab, another workspace or while wmux is in the background raises a notification instead (Settings → Notifications).',
        )}
      </p>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.terminalPanel.mouseSection', 'Mouse')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.terminalPanel.rightClick', 'Right-click')}</label>
        <select
          className="settings-select"
          value={terminalPrefs.rightClick}
          onChange={(e) => setTerminalPrefs({ rightClick: normalizeRightClickMode(e.target.value) })}
        >
          <option value="copyPaste">{t('settings.terminalPanel.rightClick.copyPaste', 'Copy selection, otherwise paste')}</option>
          <option value="paste">{t('settings.terminalPanel.rightClick.paste', 'Always paste')}</option>
          <option value="off">{t('settings.terminalPanel.rightClick.off', 'Do nothing')}</option>
        </select>
      </div>
      <p className="settings-hint">
        {t(
          'settings.terminalPanel.rightClickHint',
          'Right-click in a terminal to copy or paste, as in Windows Terminal. In apps that use the mouse (vim, tmux), the click goes to the app — hold Shift to use the clipboard.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label" htmlFor="terminal-copy-on-select">{t('settings.terminalPanel.copyOnSelect', 'Copy on select')}</label>
        <input
          id="terminal-copy-on-select"
          type="checkbox"
          className="settings-toggle"
          checked={terminalPrefs.copyOnSelect === true}
          onChange={(e) => setTerminalPrefs({ copyOnSelect: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.terminalPanel.copyOnSelectHint',
          'Releasing the mouse after selecting text copies it, as in Windows Terminal and PuTTY: drag, double-click a word or triple-click a line. In apps that use the mouse (vim, tmux), select with Shift held.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label" htmlFor="terminal-wheel-zoom">{t('settings.terminalPanel.wheelZoom', 'Zoom with Ctrl+wheel and pinch')}</label>
        <input
          id="terminal-wheel-zoom"
          type="checkbox"
          className="settings-toggle"
          checked={terminalPrefs.wheelZoom !== false}
          onChange={(e) => setTerminalPrefs({ wheelZoom: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.terminalPanel.wheelZoomHint',
          'Ctrl+wheel or a touchpad pinch zooms the pane under the pointer, and Ctrl+Shift+wheel the whole window. Ctrl+0 resets both. Turn this off if a pinch zooms when you did not mean it to.',
        )}
      </p>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.terminalPanel.scrollbackSection', 'Scrollback')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.terminalPanel.scrollbackLines', 'Scrollback lines')}</label>
        <input
          type="number"
          className="settings-input settings-input--narrow"
          value={terminalPrefs.scrollbackLines}
          min={100}
          max={100000}
          step={100}
          onChange={(e) => setTerminalPrefs({ scrollbackLines: Number(e.target.value) })}
        />
      </div>

      <div className="settings-row">
        <label className="settings-label" htmlFor="terminal-history-enabled">
          {t('settings.terminalPanel.saveOutput', 'Save terminal output across restarts')}
        </label>
        <input
          id="terminal-history-enabled"
          type="checkbox"
          className="settings-toggle"
          checked={history.state?.enabled ?? false}
          disabled={!history.state || history.pending || history.unavailable}
          aria-describedby="terminal-history-hint terminal-history-status"
          onChange={(e) => { void history.setEnabled(e.target.checked); }}
        />
      </div>
      <p className="settings-hint" id="terminal-history-hint">
        {t('settings.terminalPanel.saveOutputHint', 'Saved locally as unencrypted text. Turning this off removes saved copies without clearing open terminals.')}
      </p>
      <p className="settings-hint" id="terminal-history-status" role="status">
        {history.pending && <>{t('settings.terminalPanel.saveOutputPending', 'Updating saved-output preference…')} </>}
        {historyWarning && terminalHistoryWarningText(historyWarning, t)}
        {history.unavailable && historyWarning !== 'state' && <> {terminalHistoryWarningText('state', t)}</>}
      </p>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.terminalPanel.touchSection', 'Touch')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.terminalPanel.touchPanGain', 'Touch pan gain')}</label>
        <input
          type="number"
          className="settings-input settings-input--narrow"
          value={terminalPrefs.touchPanGain}
          min={TOUCH_PAN_GAIN_MIN}
          max={TOUCH_PAN_GAIN_MAX}
          step={0.05}
          onChange={(e) => setTerminalPrefs({ touchPanGain: normalizeTouchPanGain(Number(e.target.value)) })}
        />
      </div>
      <p className="settings-hint">
        {t('settings.terminalPanel.touchPanGainHint', 'Scroll steps sent per row of finger travel when a touch drag scrolls a full-screen app (opencode, tmux). 1 suits an app that moves one row per step; use 1 ÷ the app’s own scroll speed to make the content follow your finger: 0.33 for opencode’s default of 3. The mouse wheel, scrollback and the flick after a drag are not affected.')}
      </p>
    </div>
  );
}
