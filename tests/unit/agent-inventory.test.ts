import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  codexServerHeader,
  parseCodexMcpServers,
  parseSkillFrontmatter,
  projectKey,
  readAgentInventory,
} from '../../src/main/agent-inventory';
import { sortForDisplay } from '../../src/renderer/components/Settings/AgentInventorySettings';

/** #492: a read-only list of the skills and MCP servers the agents would load. */

let home: string;
let project: string;

function write(file: string, text: string) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'wmux-inv-home-'));
  project = mkdtempSync(join(tmpdir(), 'wmux-inv-proj-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

describe('parseSkillFrontmatter', () => {
  it('reads plain, quoted and folded values', () => {
    expect(parseSkillFrontmatter('---\nname: deploy\ndescription: "Ship it"\n---\nbody')).toEqual({ name: 'deploy', description: 'Ship it' });
    expect(parseSkillFrontmatter('---\r\nname: x\r\ndescription: >\r\n  one\r\n  two\r\n---\r\n')).toEqual({ name: 'x', description: 'one two' });
  });

  it('answers nothing without a closed frontmatter', () => {
    expect(parseSkillFrontmatter('# no frontmatter')).toEqual({});
    expect(parseSkillFrontmatter('---\nname: x\n')).toEqual({});
  });
});

describe('codexServerHeader', () => {
  it('names the server a table opens, and nothing for a sub-table or another table', () => {
    expect(codexServerHeader('[mcp_servers.github]')).toBe('github');
    expect(codexServerHeader('[mcp_servers."a.b"]')).toBe('a.b');
    expect(codexServerHeader('[mcp_servers.github.env]')).toBeNull();
    expect(codexServerHeader('[model_providers.x]')).toBeNull();
    expect(codexServerHeader('[[mcp_servers.x]]')).toBeNull();
  });

  it('reads enabled = false and the url transport', () => {
    const servers = parseCodexMcpServers('[mcp_servers.a]\ncommand = "npx"\n[mcp_servers.a.env]\nTOKEN = "secret"\n[mcp_servers.b]\nurl = "https://x"\nenabled = false\n');
    expect(servers).toEqual([
      { name: 'a', agent: 'codex', scope: 'user', transport: 'stdio', enabled: true },
      { name: 'b', agent: 'codex', scope: 'user', transport: 'http', enabled: false },
    ]);
  });
});

describe('readAgentInventory', () => {
  it('lists user and project skills for both layouts', async () => {
    write(join(home, '.claude', 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: Review a diff\n---\n');
    write(join(home, '.agents', 'skills', 'plan', 'SKILL.md'), '---\nname: plan\ndescription: Plan\n---\n');
    write(join(project, '.claude', 'skills', 'local-one', 'SKILL.md'), 'no frontmatter');
    mkdirSync(join(project, '.claude', 'skills', 'no-skill-md'), { recursive: true });
    const inv = await readAgentInventory({ home, projectRoot: project });
    expect(inv.skills).toEqual(expect.arrayContaining([
      { name: 'review', description: 'Review a diff', agent: 'claude', scope: 'user' },
      { name: 'plan', description: 'Plan', agent: 'agents', scope: 'user' },
      { name: 'local-one', description: '', agent: 'claude', scope: 'project' },
    ]));
    expect(inv.skills).toHaveLength(3);
  });

  it('lists Claude Code MCP servers in their three scopes, with .mcp.json ones turned off by the settings', async () => {
    const key = project.replace(/\\/g, '/');
    write(join(home, '.claude.json'), JSON.stringify({
      mcpServers: { github: { type: 'http', url: 'https://api.example/mcp', headers: { Authorization: 'Bearer SECRET' } } },
      projects: { [key]: { mcpServers: { db: { command: 'node', args: ['db.js', '--password=SECRET'] } }, disabledMcpjsonServers: ['slow'] } },
    }));
    write(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { slow: { command: 'x' }, fast: { type: 'sse', url: 'http://h' } } }));
    write(join(project, '.claude', 'settings.local.json'), JSON.stringify({ disabledMcpjsonServers: ['fast'] }));
    const inv = await readAgentInventory({ home, projectRoot: project });
    expect(inv.mcpServers).toEqual([
      { name: 'github', agent: 'claude', scope: 'user', transport: 'http', enabled: true },
      { name: 'db', agent: 'claude', scope: 'local', transport: 'stdio', enabled: true },
      { name: 'slow', agent: 'claude', scope: 'project', transport: 'stdio', enabled: false },
      { name: 'fast', agent: 'claude', scope: 'project', transport: 'sse', enabled: false },
    ]);
    // Nothing from a command line, a header or a URL crosses to the window.
    expect(JSON.stringify(inv)).not.toMatch(/SECRET|example|db\.js|http:\/\/h/);
  });

  it('reads the user level only without a project folder, and survives broken files', async () => {
    write(join(home, '.claude.json'), '{ not json');
    write(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { p: { command: 'x' } } }));
    const inv = await readAgentInventory({ home, projectRoot: null });
    expect(inv).toEqual({ projectRoot: null, skills: [], mcpServers: [] });
  });
});

describe('display', () => {
  it('matches project keys the way Claude Code writes them', () => {
    expect(projectKey('C:\\Users\\me\\repo\\')).toBe(projectKey('C:/Users/me/repo'));
  });

  it('puts the project level first, then sorts by name', () => {
    const sorted = sortForDisplay([
      { name: 'b', scope: 'user' }, { name: 'a', scope: 'user' }, { name: 'z', scope: 'project' }, { name: 'c', scope: 'local' },
    ]);
    expect(sorted.map((s) => s.name)).toEqual(['c', 'z', 'a', 'b']);
  });

  it('takes its project folder from the explorer gate, never from the window', () => {
    const ipc = readFileSync(join(__dirname, '../../src/main/ipc-handlers.ts'), 'utf8');
    const block = ipc.slice(ipc.indexOf('IPC_CHANNELS.AGENT_INVENTORY_GET'), ipc.indexOf('/** Gate + jail in one step'));
    expect(block).toContain('explorerRootFor(surfaceId, event.sender)');
    expect(block).toContain('root.realRoot');
  });
});
