import { useState, useEffect } from 'react';
import { useT } from '../../i18n';
import type { TranslationKey } from '../../i18n';

/**
 * Settings → General → Agent integration (issue #132).
 *
 * wmux writes into ~/.claude, ~/.config/opencode and ~/.kiro so coding agents drive
 * its browser panel, markdown views and sidebar. It used to do that silently on
 * every launch, which made deleting any of it pointless — the next launch put it
 * straight back. This panel is the "you can change your mind" half of the fix:
 * the first-launch dialog asks, and this is where the answer lives afterwards.
 *
 * State is read back from the main process rather than mirrored locally, for the
 * same reason the Explorer context-menu toggle above it does: the user can edit
 * or delete those files by hand at any moment, and a checkbox that confidently
 * reflects a cached preference rather than the disk is worse than no checkbox.
 */

type Feature = 'instructions' | 'hooks' | 'orchestrator' | 'browserMcp';

type DirStatus = 'ok' | 'invalid' | 'missing' | 'default' | 'duplicate';

interface Consent {
  decision: 'unset' | 'granted' | 'declined';
  features: Record<Feature, boolean>;
  claudeConfigDirs: Array<{ entry: string; status: DirStatus }>;
}

/** What this panel sends back: a decision, a single flipped checkbox, or the dir list. */
interface ConsentPatch {
  decision?: Consent['decision'];
  features?: Partial<Record<Feature, boolean>>;
  claudeConfigDirs?: string[];
}

const DIR_PROBLEMS: Record<Exclude<DirStatus, 'ok'>, { labelKey: TranslationKey; labelFallback: string }> = {
  invalid: {
    labelKey: 'settings.integration.configDirs.invalid',
    labelFallback: 'not an absolute local path (network paths are not supported)',
  },
  missing: {
    labelKey: 'settings.integration.configDirs.missing',
    labelFallback: 'folder not found',
  },
  default: {
    labelKey: 'settings.integration.configDirs.default',
    labelFallback: 'same folder as ~/.claude, already set up; its own browser MCP entry is not managed',
  },
  duplicate: {
    labelKey: 'settings.integration.configDirs.duplicate',
    labelFallback: 'listed twice',
  },
};

const FEATURES: Array<{ key: Feature; labelKey: TranslationKey; labelFallback: string; pathHint: string }> = [
  {
    key: 'instructions',
    labelKey: 'settings.integration.instructions',
    labelFallback: 'Agent instructions',
    pathHint: '~/.claude/CLAUDE.md · ~/.config/opencode/AGENTS.md · ~/.kiro/steering/wmux.md · ~/.omp/agent/AGENTS.md · ~/.pi/agent/extensions/wmux/ · ~/.grok/rules/wmux.md · ~/.qwen/QWEN.md · CLAUDE.md and skills/wmux/ in each extra Claude Code config directory',
  },
  {
    key: 'hooks',
    labelKey: 'settings.integration.hooks',
    labelFallback: 'Status hooks',
    pathHint: '~/.claude/settings.json (Windows and running WSL distros) · ~/.pi/agent/extensions/wmux/ · ~/.grok/hooks/wmux.json · ~/.gemini/config/plugins/wmux/ · ~/.qwen/settings.json · %LOCALAPPDATA%\\hermes\\plugins\\wmux\\ · settings.json in each extra Claude Code config directory',
  },
  {
    key: 'orchestrator',
    labelKey: 'settings.integration.orchestrator',
    labelFallback: 'Orchestrator plugin',
    // OpenCode only since 2.12.0. The Claude Code plugin this also used to
    // install is deprecated (issue #239) and is uninstalled whichever way this
    // toggle is set, so naming ~/.claude/plugins/ here would promise a write
    // that no longer happens — and the hint is the only place a user can see
    // what a checkbox actually touches.
    pathHint: '~/.config/opencode/plugin/',
  },
  {
    key: 'browserMcp',
    labelKey: 'settings.integration.browserMcp',
    labelFallback: 'Browser panel for MCP',
    pathHint: '~/.claude.json · ~/.qwen/settings.json · .claude.json and settings.json in each extra Claude Code config directory',
  },
];

export default function AgentIntegrationSettings() {
  const t = useT();
  const [consent, setConsent] = useState<Consent | null>(null);
  const [busy, setBusy] = useState(false);
  // Null until typed in. Held apart from `consent`, which every toggle replaces
  // with main's reply, so flipping a checkbox cannot discard an unsaved edit.
  const [dirsDraft, setDirsDraft] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    window.wmux?.integration?.get?.()
      .then((c: unknown) => { if (!cancelled) setConsent(c as Consent); })
      .catch(() => { /* main unreachable — leave the panel in its loading state */ });
    return () => { cancelled = true; };
  }, []);

  // Trust what main reports back over what was requested: applying a change also
  // adds or removes files, and a partial failure must leave the checkboxes
  // showing what actually happened.
  const push = async (partial: ConsentPatch): Promise<Consent | null> => {
    setBusy(true);
    try {
      const next = (await window.wmux?.integration?.set?.(partial)) as Consent | undefined;
      if (next) setConsent(next);
      return next ?? null;
    } catch {
      /* leave the previous state visible rather than inventing one */
      return null;
    } finally {
      setBusy(false);
    }
  };

  const enabled = consent?.decision === 'granted';
  const dirs = consent?.claudeConfigDirs ?? [];
  const savedDirs = dirs.map((d) => d.entry).join('\n');
  const dirsText = dirsDraft ?? savedDirs;

  // An explicit button, not save-on-change or on blur: each save writes into the
  // user's home, a half-typed path can be a real folder, and React fires no
  // onBlur when closing Settings unmounts the box.
  const saveDirs = async () => {
    const lines = dirsText.split('\n').map((line) => line.trim()).filter(Boolean);
    const reply = await push({ claudeConfigDirs: lines });
    // Main answers with the old list when it could not write its settings file.
    if (reply?.claudeConfigDirs.map((d) => d.entry).join('\n') === lines.join('\n')) setDirsDraft(null);
  };

  return (
    <>
      <div className="settings-divider" />
      <h3 className="settings-section-title">
        {t('settings.integration.section', 'Agent integration')}
      </h3>

      <div className="settings-row">
        <label className="settings-label">
          {t('settings.integration.enable', 'Let wmux configure Claude Code, OpenCode, Kiro, omp, pi and Grok')}
        </label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={enabled}
          disabled={busy || consent === null}
          onChange={(e) => push({ decision: e.target.checked ? 'granted' : 'declined' })}
        />
      </div>

      <p className="settings-hint">
        {t(
          'settings.integration.hint',
          'wmux edits files in your home directory so coding agents can drive its browser panel, markdown views and sidebar status. Turning something off here also removes what it wrote.',
        )}
      </p>

      {FEATURES.map((f) => (
        <div className="settings-row" key={f.key}>
          <label className="settings-label">
            {t(f.labelKey, f.labelFallback)}
            <span className="settings-hint" style={{ display: 'block', opacity: 0.65 }}>{f.pathHint}</span>
          </label>
          <input
            type="checkbox"
            className="settings-toggle"
            checked={!!consent?.features?.[f.key] && enabled}
            // Sub-features of an integration that is off are not merely
            // unchecked, they are meaningless — disable them rather than let
            // one be ticked while nothing it controls can run.
            disabled={busy || !enabled}
            onChange={(e) => push({ features: { [f.key]: e.target.checked } })}
          />
        </div>
      ))}

      <div className="settings-row settings-row--column">
        <label className="settings-label" htmlFor="integration-config-dirs">
          {t('settings.integration.configDirs', 'Extra Claude Code config directories')}
        </label>
        <textarea
          id="integration-config-dirs"
          className="settings-input ql-profile__commands"
          value={dirsText}
          placeholder={t('settings.integration.configDirs.placeholder', 'One directory per line, e.g. ~/.claude-personal')}
          rows={3}
          spellCheck={false}
          disabled={busy || !enabled}
          onChange={(e) => setDirsDraft(e.target.value)}
        />
        <button
          className="settings-btn settings-btn--secondary"
          style={{ alignSelf: 'flex-start' }}
          disabled={busy || !enabled || dirsText === savedDirs}
          onClick={saveDirs}
        >
          {t('settings.integration.configDirs.save', 'Save')}
        </button>
        {dirs.map((d, i) => d.status !== 'ok' && (
          <span className="settings-hint" key={i}>
            {d.entry}: {t(DIR_PROBLEMS[d.status].labelKey, DIR_PROBLEMS[d.status].labelFallback)}
          </span>
        ))}
      </div>
    </>
  );
}
