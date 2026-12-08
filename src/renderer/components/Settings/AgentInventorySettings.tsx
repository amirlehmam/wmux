import { useCallback, useEffect, useState } from 'react';
import type { AgentInventory, InventoryMcpServer, InventorySkill } from '../../../shared/types';
import { useT, type TranslationKey } from '../../i18n';

/**
 * Settings → Skills & MCP (#492): what the agents would load, read-only.
 *
 * Each agent decides what it loads and how to switch it off (Claude Code's
 * `/mcp`, its settings files), so this tab only lists: the user level, and the
 * project level for the folder of the pane that had focus when Settings was
 * opened. Main reads the files (src/main/agent-inventory.ts) and sends names,
 * descriptions and scopes, never a command or a credential.
 */

const SKILL_AGENT_KEYS: Record<InventorySkill['agent'], TranslationKey> = {
  claude: 'settings.inventory.agent.claude',
  agents: 'settings.inventory.agent.agents',
};
const MCP_AGENT_KEYS: Record<InventoryMcpServer['agent'], TranslationKey> = {
  claude: 'settings.inventory.agent.claude',
  codex: 'settings.inventory.agent.codex',
};
const SCOPE_KEYS: Record<InventorySkill['scope'] | InventoryMcpServer['scope'], TranslationKey> = {
  user: 'settings.inventory.scope.user',
  project: 'settings.inventory.scope.project',
  local: 'settings.inventory.scope.local',
};

/** Project entries first (what is particular to this folder), then by name. */
export function sortForDisplay<T extends { scope: string; name: string }>(items: readonly T[]): T[] {
  const rank = (scope: string) => (scope === 'user' ? 1 : 0);
  return [...items].sort((a, b) => rank(a.scope) - rank(b.scope) || a.name.localeCompare(b.name));
}

export default function AgentInventorySettings({ surfaceId }: { surfaceId?: string | null }) {
  const t = useT();
  const [inventory, setInventory] = useState<AgentInventory | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    const get = window.wmux?.agentInventory?.get;
    if (!get) { setFailed(true); return; }
    get(surfaceId ?? null).then(
      (result: AgentInventory) => setInventory(result),
      () => setFailed(true),
    );
  }, [surfaceId]);

  useEffect(() => { load(); }, [load]);

  const skills = inventory ? sortForDisplay(inventory.skills) : [];
  const servers = inventory ? sortForDisplay(inventory.mcpServers) : [];

  return (
    <div className="settings-section agent-inventory">
      <p className="settings-hint settings-hint--lead">
        {t(
          'settings.inventory.lead',
          'What Claude Code and Codex would load in this workspace. Read-only: switch a server or skill off in the agent itself (for Claude Code, /mcp or its settings files).',
        )}
      </p>
      <div className="settings-row">
        <span className="settings-label agent-inventory__folder" title={inventory?.projectRoot ?? undefined}>
          {inventory?.projectRoot
            ? t('settings.inventory.folder', 'Project folder: {path}').replace('{path}', inventory.projectRoot)
            : t('settings.inventory.noFolder', 'No project folder: focus a terminal pane, then open Settings again, to see its project level.')}
        </span>
        <button type="button" className="settings-button" onClick={load}>
          {t('settings.inventory.refresh', 'Refresh')}
        </button>
      </div>
      {failed && <p className="settings-hint">{t('settings.inventory.failed', 'Could not read the agent configuration.')}</p>}

      <div className="settings-divider" />
      <h3 className="settings-section-title">
        {t('settings.inventory.mcpSection', 'MCP servers')} ({servers.length})
      </h3>
      {inventory && servers.length === 0 && (
        <p className="settings-hint">{t('settings.inventory.noMcp', 'No MCP server configured.')}</p>
      )}
      <ul className="agent-inventory__list">
        {servers.map((server) => (
          <li key={`${server.agent}:${server.scope}:${server.name}`} className="agent-inventory__item" data-enabled={server.enabled}>
            <span className="agent-inventory__name">{server.name}</span>
            <span className="agent-inventory__badge">{t(MCP_AGENT_KEYS[server.agent])}</span>
            <span className="agent-inventory__badge">{t(SCOPE_KEYS[server.scope])}</span>
            <span className="agent-inventory__badge">{server.transport}</span>
            {!server.enabled && <span className="agent-inventory__badge agent-inventory__badge--off">{t('settings.inventory.off', 'off')}</span>}
          </li>
        ))}
      </ul>

      <div className="settings-divider" />
      <h3 className="settings-section-title">
        {t('settings.inventory.skillsSection', 'Skills')} ({skills.length})
      </h3>
      {inventory && skills.length === 0 && (
        <p className="settings-hint">{t('settings.inventory.noSkills', 'No skill installed.')}</p>
      )}
      <ul className="agent-inventory__list">
        {skills.map((skill) => (
          <li key={`${skill.agent}:${skill.scope}:${skill.name}`} className="agent-inventory__item">
            <span className="agent-inventory__name">{skill.name}</span>
            <span className="agent-inventory__badge">{t(SKILL_AGENT_KEYS[skill.agent])}</span>
            <span className="agent-inventory__badge">{t(SCOPE_KEYS[skill.scope])}</span>
            {skill.description && <span className="agent-inventory__description">{skill.description}</span>}
          </li>
        ))}
      </ul>
      <p className="settings-hint">
        {t('settings.inventory.pluginsNote', 'Skills that come with a Claude Code plugin are not listed here; /plugin in Claude Code shows them.')}
      </p>
    </div>
  );
}
