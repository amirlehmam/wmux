import { promises as fsp } from 'fs';
import * as path from 'path';
import type { AgentInventory, InventoryMcpServer, InventorySkill } from '../shared/types';

/**
 * What the agents would load in a workspace: their skills and MCP servers
 * (#492). Read-only, and only for display.
 *
 * Each agent keeps these in its own files, and switching one on or off is the
 * agent's own business (Claude Code's `/mcp`, its settings files). wmux only
 * lists them, so a user can see what is in a project before an agent spends
 * context on it. Nothing here writes, so it is not behind the consent gate of
 * agent-integration.ts, which guards writes.
 *
 * Sources, all optional (a missing or unreadable file lists nothing):
 * - Claude Code skills: `~/.claude/skills/<name>/SKILL.md` (user) and
 *   `<project>/.claude/skills/<name>/SKILL.md` (project).
 * - Agent Skills, the shared layout Codex reads: `~/.agents/skills`,
 *   `~/.codex/skills` (user) and `<project>/.agents/skills` (project).
 * - Claude Code MCP servers: `mcpServers` in `~/.claude.json` (user), its
 *   `projects[<project>].mcpServers` (local) and `<project>/.mcp.json`
 *   (project). A `.mcp.json` server named in `disabledMcpjsonServers`
 *   (`~/.claude.json` project entry, `.claude/settings.local.json`,
 *   `.claude/settings.json`) is shown as off.
 * - Codex MCP servers: `[mcp_servers.<name>]` in `~/.codex/config.toml`.
 *
 * What crosses to the renderer is a name, a description, a scope and a
 * transport word. Never a command line, an argument, an environment variable,
 * a header or a URL: those are where MCP configs keep their tokens.
 */

/** Skills per folder, so a huge folder cannot stall the listing. */
const MAX_SKILLS_PER_DIR = 500;
/** Bytes of a SKILL.md read for its frontmatter. */
const SKILL_HEAD_BYTES = 8 * 1024;
/** ~/.claude.json grows with history; past this it is not parsed. */
const MAX_CONFIG_BYTES = 32 * 1024 * 1024;
const MAX_DESCRIPTION = 300;

async function readHead(file: string, bytes: number): Promise<string | null> {
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(file, 'r');
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readSmall(file: string): Promise<string | null> {
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
    return await fsp.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  const text = await readSmall(file);
  if (text === null) return null;
  try {
    const value = JSON.parse(text.replace(/^﻿/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** `name` and `description` from a SKILL.md's YAML frontmatter (single-line or folded scalars). */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  // String search rather than one regex over the file: a lazy match across
  // the head backtracks on a file with no closing fence.
  const body = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  if (!body.startsWith('---\n')) return {};
  const end = body.indexOf('\n---', 3);
  if (end < 0) return {};
  const lines = body.slice(4, end).split('\n');
  const out: { name?: string; description?: string } = {};
  for (let i = 0; i < lines.length; i++) {
    const colon = lines[i].indexOf(':');
    const key = colon > 0 ? lines[i].slice(0, colon) : '';
    if (key !== 'name' && key !== 'description') continue;
    let value = lines[i].slice(colon + 1).trim();
    if (/^[>|][-+]?$/.test(value)) {
      // A block scalar: the indented lines that follow.
      const parts: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        parts.push(lines[++i].trim());
      }
      value = parts.filter(Boolean).join(' ');
    } else if (/^(["']).*\1$/.test(value)) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function clip(text: string | undefined): string {
  if (!text) return '';
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_DESCRIPTION ? `${flat.slice(0, MAX_DESCRIPTION - 1)}…` : flat;
}

async function listSkills(dir: string, agent: InventorySkill['agent'], scope: InventorySkill['scope']): Promise<InventorySkill[]> {
  let entries: import('fs').Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills: InventorySkill[] = [];
  for (const entry of entries.slice(0, MAX_SKILLS_PER_DIR)) {
    // A link to a skill folder is how skill managers install them, so it is followed for its SKILL.md.
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('.')) continue;
    const head = await readHead(path.join(dir, entry.name, 'SKILL.md'), SKILL_HEAD_BYTES);
    if (head === null) continue;
    const meta = parseSkillFrontmatter(head);
    skills.push({ name: clip(meta.name) || entry.name, description: clip(meta.description), agent, scope });
  }
  return skills;
}

function transportOf(config: unknown): InventoryMcpServer['transport'] {
  if (!config || typeof config !== 'object') return 'unknown';
  const c = config as Record<string, unknown>;
  if (c.type === 'http' || c.type === 'streamable-http') return 'http';
  if (c.type === 'sse') return 'sse';
  if (c.type === 'stdio' || typeof c.command === 'string') return 'stdio';
  if (typeof c.url === 'string') return 'http';
  return 'unknown';
}

function serversOf(
  block: unknown,
  scope: InventoryMcpServer['scope'],
  disabled: ReadonlySet<string> = new Set(),
): InventoryMcpServer[] {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return [];
  return Object.entries(block as Record<string, unknown>).map(([name, config]) => ({
    name: clip(name),
    agent: 'claude' as const,
    scope,
    transport: transportOf(config),
    enabled: !disabled.has(name),
  }));
}

/** A path as Claude Code keys its projects: forward slashes, no trailing one, case-folded on Windows. */
export function projectKey(p: string): string {
  let slashed = p.replace(/\\/g, '/');
  while (slashed.length > 1 && slashed.endsWith('/')) slashed = slashed.slice(0, -1);
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

const BARE_KEY_CHAR = /^[A-Za-z0-9_-]$/;

/**
 * The server a `[mcp_servers.<name>]` header opens, or null for any other
 * table, a sub-table (`[mcp_servers.<name>.env]`) included. Parsed by hand
 * rather than with one regex of optional groups, which backtracks.
 */
export function codexServerHeader(line: string): string | null {
  if (!line.startsWith('[') || !line.endsWith(']') || line.startsWith('[[')) return null;
  const inner = line.slice(1, -1).trim();
  const prefix = 'mcp_servers.';
  if (!inner.startsWith(prefix)) return null;
  const rest = inner.slice(prefix.length);
  if (rest.startsWith('"')) {
    const close = rest.indexOf('"', 1);
    return close > 1 && close === rest.length - 1 ? rest.slice(1, close) : null;
  }
  if (rest.length === 0) return null;
  for (const ch of rest) if (!BARE_KEY_CHAR.test(ch)) return null;
  return rest;
}

/** The `[mcp_servers.<name>]` tables of a Codex config.toml, by header, with their `enabled = false`. */
export function parseCodexMcpServers(toml: string): InventoryMcpServer[] {
  const servers = new Map<string, InventoryMcpServer>();
  let current: InventoryMcpServer | null = null;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      // [mcp_servers.name] or [mcp_servers."a.b"]; a sub-table such as [mcp_servers.name.env] is part of it.
      const name = codexServerHeader(line);
      if (name === null) { current = null; continue; }
      current = servers.get(name) ?? { name: clip(name), agent: 'codex', scope: 'user', transport: 'stdio', enabled: true };
      servers.set(name, current);
      continue;
    }
    if (!current) continue;
    if (/^url\s*=/.test(line)) current.transport = 'http';
    if (/^enabled\s*=\s*false\b/.test(line)) current.enabled = false;
  }
  return [...servers.values()];
}

export async function readAgentInventory(opts: { home: string; projectRoot: string | null }): Promise<AgentInventory> {
  const { home, projectRoot } = opts;
  const skillDirs: Array<[string, InventorySkill['agent'], InventorySkill['scope']]> = [
    [path.join(home, '.claude', 'skills'), 'claude', 'user'],
    [path.join(home, '.agents', 'skills'), 'agents', 'user'],
    [path.join(home, '.codex', 'skills'), 'agents', 'user'],
  ];
  if (projectRoot) {
    skillDirs.push([path.join(projectRoot, '.claude', 'skills'), 'claude', 'project']);
    skillDirs.push([path.join(projectRoot, '.agents', 'skills'), 'agents', 'project']);
  }
  const skills = (await Promise.all(skillDirs.map(([dir, agent, scope]) => listSkills(dir, agent, scope)))).flat();

  const claudeJson = await readJson(path.join(home, '.claude.json'));
  const mcpServers: InventoryMcpServer[] = serversOf(claudeJson?.mcpServers, 'user');
  if (projectRoot) {
    const projects = claudeJson?.projects;
    const wanted = projectKey(projectRoot);
    const entry = projects && typeof projects === 'object'
      ? Object.entries(projects as Record<string, unknown>).find(([key]) => projectKey(key) === wanted)?.[1] as Record<string, unknown> | undefined
      : undefined;
    mcpServers.push(...serversOf(entry?.mcpServers, 'local'));
    const [localSettings, sharedSettings, mcpJson] = await Promise.all([
      readJson(path.join(projectRoot, '.claude', 'settings.local.json')),
      readJson(path.join(projectRoot, '.claude', 'settings.json')),
      readJson(path.join(projectRoot, '.mcp.json')),
    ]);
    const disabled = new Set([
      ...stringList(entry?.disabledMcpjsonServers),
      ...stringList(localSettings?.disabledMcpjsonServers),
      ...stringList(sharedSettings?.disabledMcpjsonServers),
    ]);
    mcpServers.push(...serversOf(mcpJson?.mcpServers, 'project', disabled));
  }
  const codexToml = await readSmall(path.join(home, '.codex', 'config.toml'));
  if (codexToml) mcpServers.push(...parseCodexMcpServers(codexToml));

  return { projectRoot, skills, mcpServers };
}
