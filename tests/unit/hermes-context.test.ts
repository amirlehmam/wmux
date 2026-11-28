import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HERMES_ROUTING_ENV,
  defaultHermesHome,
  ensureHermesPlugin,
  findHermesExecutable,
  getHermesHome,
  getHermesPluginDir,
  hermesConfigDisablesWmux,
  hermesConfigEnablesWmux,
  hermesConfigList,
  hermesConfigRoutesPanes,
  hermesProfiles,
  parseHermesListOutput,
  removeHermesPlugin,
  type HermesRunner,
} from '../../src/main/hermes-context';
import { INTEGRATION_CONSENT_DETAIL } from '../../src/main/agent-integration';
import { identifyAgentCommand } from '../../src/main/agent-argv';
import { isFileEditTool } from '../../src/shared/agent-tools';

const SRC = path.join(__dirname, '../../resources/hermes-plugin');
const ROUTED = `terminal:\n  client_env_passthrough: [${HERMES_ROUTING_ENV.join(', ')}]\n`;

let home: string;
let hermesHome: string;
let env: NodeJS.ProcessEnv;
let calls: Array<{ profile: string; args: string[] }>;
/** What the fake `hermes config get` prints, per profile. */
let passthroughOut: Record<string, string>;

const run: HermesRunner = async (_home, profile, args) => {
  calls.push({ profile, args });
  if (args[0] === 'config' && args[1] === 'get') return { code: 0, stdout: passthroughOut[profile] ?? '[]\n' };
  return { code: 0, stdout: '' };
};
const callsOf = (kind: string) => calls.filter((c) => `${c.args[0]} ${c.args[1]}` === kind);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-hermes-'));
  hermesHome = path.join(home, 'hermes-home');
  env = { HERMES_HOME: hermesHome };
  calls = [];
  passthroughOut = {};
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const pluginFile = (name: string, dir = hermesHome) => path.join(getHermesPluginDir(dir), name);
const writeConfig = (yaml: string, dir = hermesHome) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.yaml'), yaml);
};
const install = () => ensureHermesPlugin({ env, home, srcDir: SRC, run });

describe('Hermes home and profiles', () => {
  it('defaults to %LOCALAPPDATA%\\hermes on Windows and ~/.hermes elsewhere', () => {
    expect(defaultHermesHome({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'C:\\Users\\u', 'win32'))
      .toBe(path.join('C:\\Users\\u\\AppData\\Local', 'hermes'));
    expect(defaultHermesHome({}, '/home/u', 'linux')).toBe(path.join('/home/u', '.hermes'));
  });

  it('honours HERMES_HOME only when absolute', () => {
    expect(getHermesHome({ HERMES_HOME: hermesHome }, home)).toBe(path.normalize(hermesHome));
    expect(getHermesHome({ HERMES_HOME: 'relative/dir' }, home)).toBe(defaultHermesHome({ HERMES_HOME: 'relative/dir' }, home));
  });

  it('lists the root profile and every named profile that has a config', () => {
    writeConfig('', path.join(hermesHome, 'profiles', 'work'));
    fs.mkdirSync(path.join(hermesHome, 'profiles', 'half-made'), { recursive: true });
    expect(hermesProfiles(hermesHome).map((p) => p.name)).toEqual(['default', 'work']);
  });
});

describe('Hermes plugin install', () => {
  it('is named in the consent prompt, with the config it changes (#132)', () => {
    expect(INTEGRATION_CONSENT_DETAIL).toContain('plugins\\wmux\\');
    expect(INTEGRATION_CONSENT_DETAIL).toContain('hermes plugins enable wmux');
    expect(INTEGRATION_CONSENT_DETAIL).toContain('client_env_passthrough');
  });

  it('writes nothing where Hermes has never run (#132)', async () => {
    await install();
    expect(fs.existsSync(hermesHome)).toBe(false);
    expect(calls).toEqual([]);
  });

  it('installs into every profile, routes panes and enables the plugin there', async () => {
    writeConfig('model: x\n');
    const work = path.join(hermesHome, 'profiles', 'work');
    writeConfig('model: y\n', work);
    await install();
    for (const dir of [hermesHome, work]) {
      for (const name of ['plugin.yaml', '__init__.py']) {
        expect(fs.readFileSync(pluginFile(name, dir), 'utf-8')).toBe(fs.readFileSync(path.join(SRC, name), 'utf-8'));
      }
    }
    expect(callsOf('config set').map((c) => [c.profile, JSON.parse(c.args[3])]))
      .toEqual([['default', [...HERMES_ROUTING_ENV]], ['work', [...HERMES_ROUTING_ENV]]]);
    expect(callsOf('plugins enable').map((c) => c.profile)).toEqual(['default', 'work']);
    expect(callsOf('plugins enable')[0].args).toEqual(['plugins', 'enable', 'wmux', '--no-allow-tool-override']);
  });

  it('keeps the user\'s own passthrough names when adding wmux\'s', async () => {
    writeConfig('terminal:\n  client_env_passthrough: [GEM_HOME]\n');
    passthroughOut.default = '- GEM_HOME\n';
    await install();
    expect(JSON.parse(callsOf('config set')[0].args[3])).toEqual(['GEM_HOME', ...HERMES_ROUTING_ENV]);
  });

  it('never touches config.yaml itself', async () => {
    writeConfig('model: x\n');
    await install();
    expect(fs.readFileSync(path.join(hermesHome, 'config.yaml'), 'utf-8')).toBe('model: x\n');
  });

  it('calls Hermes for nothing once installed, routed and enabled', async () => {
    writeConfig(`${ROUTED}plugins:\n  enabled:\n    - wmux\n`);
    await install();
    calls = [];
    await install();
    expect(calls).toEqual([]);
  });

  // Hermes pins an admitted plugin's contents: an update that is not
  // re-enabled is never loaded again.
  it('re-enables after updating the plugin files, even when already enabled', async () => {
    writeConfig(`${ROUTED}plugins:\n  enabled: [wmux]\n`);
    fs.mkdirSync(getHermesPluginDir(hermesHome), { recursive: true });
    for (const name of ['plugin.yaml', '__init__.py']) {
      fs.writeFileSync(pluginFile(name), '# wmux-plugin-version: 0\n');
    }
    fs.mkdirSync(pluginFile('__pycache__'));
    await install();
    expect(callsOf('plugins enable').map((c) => c.profile)).toEqual(['default']);
    expect(fs.existsSync(pluginFile('__pycache__'))).toBe(false);
  });

  it('respects a plugin the user disabled in Hermes', async () => {
    writeConfig('plugins:\n  enabled: []\n  disabled:\n    - wmux\n');
    await install();
    expect(calls).toEqual([]);
  });

  it('leaves a same-named plugin of the user alone', async () => {
    const dir = getHermesPluginDir(hermesHome);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '__init__.py'), 'def register(ctx): pass\n');
    await install();
    await removeHermesPlugin({ env, home, run });
    expect(fs.readFileSync(path.join(dir, '__init__.py'), 'utf-8')).toBe('def register(ctx): pass\n');
    expect(calls).toEqual([]);
  });

  it('completes and removes an install interrupted after plugin.yaml', async () => {
    fs.mkdirSync(getHermesPluginDir(hermesHome), { recursive: true });
    fs.copyFileSync(path.join(SRC, 'plugin.yaml'), pluginFile('plugin.yaml'));
    await removeHermesPlugin({ env, home, run });
    expect(fs.existsSync(getHermesPluginDir(hermesHome))).toBe(false);
    fs.mkdirSync(getHermesPluginDir(hermesHome), { recursive: true });
    fs.copyFileSync(path.join(SRC, 'plugin.yaml'), pluginFile('plugin.yaml'));
    await install();
    expect(fs.existsSync(pluginFile('__init__.py'))).toBe(true);
  });

  it('removes everything it wrote, and only its own passthrough names', async () => {
    writeConfig('model: x\n');
    await install();
    writeConfig(`terminal:\n  client_env_passthrough: [GEM_HOME, ${HERMES_ROUTING_ENV.join(', ')}]\n`);
    passthroughOut.default = ['GEM_HOME', ...HERMES_ROUTING_ENV].map((n) => `  - ${n}`).join('\n');
    calls = [];
    await removeHermesPlugin({ env, home, run });
    expect(fs.existsSync(getHermesPluginDir(hermesHome))).toBe(false);
    expect(JSON.parse(callsOf('config set')[0].args[3])).toEqual(['GEM_HOME']);
  });

  it('leaves passthrough alone on removal when wmux never added to it', async () => {
    writeConfig('terminal:\n  client_env_passthrough: [GEM_HOME]\n');
    await removeHermesPlugin({ env, home, run });
    expect(calls).toEqual([]);
  });
});

describe('config scanning', () => {
  it.each([
    ['plugins:\n  enabled:\n    - wmux\n', true],
    ['plugins:\n  enabled:\n    - "wmux"   # ours\n', true],
    ['plugins:\n  enabled: [memory-wiki, wmux]\n', true],
    ['plugins:\n  enabled:\n    - memory-wiki\n  disabled:\n    - wmux\n', false],
    ['other:\n  enabled:\n    - wmux\n', false],
    ['', false],
  ])('enabled: %j -> %s', (yaml, want) => {
    expect(hermesConfigEnablesWmux(yaml)).toBe(want);
  });

  it('reads plugins.disabled', () => {
    expect(hermesConfigDisablesWmux('plugins:\n  disabled: [wmux]\n')).toBe(true);
    expect(hermesConfigDisablesWmux('plugins:\n  disabled: []\n')).toBe(false);
  });

  it('reads a nested list the way Hermes writes it', () => {
    const yaml = 'terminal:\n  # comment\n  client_env_passthrough: ["GEM_HOME", WMUX] # x\n  backend: local\nmodel: y\n';
    expect(hermesConfigList(yaml, 'terminal', 'client_env_passthrough')).toEqual(['GEM_HOME', 'WMUX']);
    expect(hermesConfigList('terminal:\n  backend: local\n', 'terminal', 'client_env_passthrough')).toBeNull();
    expect(hermesConfigRoutesPanes(ROUTED)).toBe(true);
    expect(hermesConfigRoutesPanes('terminal:\n  client_env_passthrough: [WMUX]\n')).toBe(false);
  });

  it.each([
    ['- WMUX\r\n  - WMUX_CLI\r\n', ['WMUX', 'WMUX_CLI']],
    ['dependency lock still held\n[]\n', []],
    ["['GEM_HOME', 'X']\n", ['GEM_HOME', 'X']],
    ['oops\n', null],
  ])('parses `hermes config get` output %j', (out, want) => {
    expect(parseHermesListOutput(out)).toEqual(want);
  });
});

describe('findHermesExecutable', () => {
  it('only looks inside the Hermes home', () => {
    expect(findHermesExecutable(hermesHome, 'win32')).toBeNull();
    fs.mkdirSync(path.join(hermesHome, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(hermesHome, 'bin', 'hermes.exe'), '');
    expect(findHermesExecutable(hermesHome, 'win32')).toBe(path.join(hermesHome, 'bin', 'hermes.exe'));
  });
});

describe('Hermes as an agent kind', () => {
  it('names a hermes command line and counts write_file as an edit', () => {
    expect(identifyAgentCommand('hermes')).toBe('hermes');
    expect(identifyAgentCommand('C:\\Users\\u\\AppData\\Local\\hermes\\bin\\hermes.exe chat')).toBe('hermes');
    expect(isFileEditTool('write_file')).toBe(true);
  });
});

// The plugin itself, run under a real Python with a fake Hermes ctx, a stand-in
// for Hermes's per-session client env, and a fake wmux-hook.js that records
// which pane each event was sent to.
const python = ['python3', 'python', 'py'].find((cmd) => spawnSync(cmd, ['--version']).status === 0);

describe.skipIf(!python)('Hermes plugin (Python)', () => {
  interface Recorded { event: string; surface: string; token: string; payload: Record<string, unknown> }

  /**
   * `script` runs with `fire(hook, **kwargs)`, `bind(surface | None)` (the
   * session's client env, as Hermes binds it per turn) and `unbind()`. The
   * process env plays the shared gateway's: it names a pane, surf-GATEWAY,
   * that no session here belongs to.
   */
  function run(script: string, opts: { oldHermes?: boolean; gatewayEnv?: Record<string, string> } = {}) {
    const cliDir = path.join(home, 'cli');
    fs.mkdirSync(cliDir, { recursive: true });
    const log = path.join(home, 'events.jsonl');
    fs.writeFileSync(path.join(cliDir, 'wmux-hook.js'),
      `let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{require('fs').appendFileSync(${JSON.stringify(log)},JSON.stringify({event:process.argv[3],surface:process.env.WMUX_SURFACE_ID,token:process.env.WMUX_PIPE_TOKEN||'',payload:JSON.parse(d||'{}')})+'\\n')});`);
    fs.writeFileSync(path.join(cliDir, 'wmux.js'), '');
    const appData = path.join(home, 'appdata');
    fs.mkdirSync(path.join(appData, 'wmux'), { recursive: true });
    fs.writeFileSync(path.join(appData, 'wmux', 'pipe-token'), 'file-token\n');
    const cli = path.join(cliDir, 'wmux.js');
    const fakeHermes = opts.oldHermes ? '' : `
import types
_agent = types.ModuleType("agent"); _sce = types.ModuleType("agent.session_client_env")
_bound = {"env": None}
_sce.bound_client_env = lambda: _bound["env"]
_agent.session_client_env = _sce
sys.modules["agent"] = _agent; sys.modules["agent.session_client_env"] = _sce
def bind(surface):
    _bound["env"] = None if surface is None else {"WMUX": "1", "WMUX_SURFACE_ID": surface, "WMUX_CLI": ${JSON.stringify(cli)}, "WMUX_NODE": ${JSON.stringify(process.execPath)}, "PATH": "x"}
def unbind():
    _bound["env"] = None
`;
    const driver = `
import importlib.util, sys
${fakeHermes}
spec = importlib.util.spec_from_file_location("wmux_plugin", ${JSON.stringify(path.join(SRC, '__init__.py'))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
hooks = {}
class Ctx:
    def register_hook(self, name, fn): hooks[name] = fn
m.register(Ctx())
def fire(name, **kw):
    hooks[name](**kw)
${script}
for rep in list(m._reporters.values()):
    rep.flush(10)
print(",".join(sorted(hooks)))
`;
    const gateway = opts.gatewayEnv ?? {
      WMUX: '1', WMUX_SURFACE_ID: 'surf-GATEWAY', WMUX_CLI: cli, WMUX_NODE: process.execPath, WMUX_PIPE_TOKEN: 'stale-token',
    };
    const res = spawnSync(python as string, ['-c', driver], {
      env: { ...process.env, APPDATA: appData, PYTHONDONTWRITEBYTECODE: '1', ...gateway },
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(res.stderr).toBe('');
    const events: Recorded[] = fs.existsSync(log)
      ? fs.readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
      : [];
    return { hooks: res.stdout.trim(), events };
  }
  const names = (events: Recorded[]) => events.map((e) => e.event);

  it('reports a session into the pane its client ran in, never the gateway\'s', () => {
    const { hooks, events } = run(`
bind("surf-A")
fire("on_session_start", session_id="s1", platform="cli")
fire("pre_llm_call", session_id="s1", user_message="fix it")
fire("pre_tool_call", session_id="s1", tool_name="terminal", tool_call_id="call_1", args={"command": "rm -rf x"})
fire("on_human_input_request", kind="approval", request_id="r", session_id="s1", prompt="rm -rf x")
fire("post_tool_call", session_id="s1", tool_name="terminal", tool_call_id="call_1", args={}, result="")
fire("post_tool_call", session_id="s1", tool_name="write_file", tool_call_id="call_2", args={"path": "a.txt", "content": "secret"}, result="")
fire("on_session_end", session_id="s1", completed=True)
fire("on_session_finalize", session_id="s1")
`);
    expect(hooks.split(',')).toHaveLength(8);
    expect(names(events)).toEqual([
      'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Notification', 'PostToolUse', 'PostToolUse', 'Stop', 'SessionEnd',
    ]);
    expect(new Set(events.map((e) => e.surface))).toEqual(new Set(['surf-A']));
    // The token comes from wmux's token file, never the gateway's stale copy.
    expect(new Set(events.map((e) => e.token))).toEqual(new Set(['file-token']));
    expect(events[1].payload).toEqual({ prompt: 'fix it' });
    expect(events[2].payload).toEqual({ tool_name: 'Bash', tool_use_id: 'call_1' });
    expect(events[3].payload).toEqual({ message: 'Hermes needs your approval: rm -rf x', notification_type: 'permission_prompt' });
    // Only the path of an edit crosses, never its content.
    expect(events[5].payload).toEqual({ tool_name: 'Write', tool_use_id: 'call_2', tool_input: { file_path: 'a.txt' } });
    // A session id would be filed as Claude's and typed into `claude --resume`.
    expect(JSON.stringify(events)).not.toContain('"session_id"');
  });

  it('keeps two panes\' sessions apart in one gateway', () => {
    const { events } = run(`
bind("surf-A"); fire("pre_llm_call", session_id="a", user_message="one")
bind("surf-B"); fire("pre_llm_call", session_id="b", user_message="two")
bind("surf-A"); fire("on_session_end", session_id="a", completed=True)
bind("surf-B"); fire("on_session_end", session_id="b", completed=True)
`);
    const bySurface = (s: string) => events.filter((e) => e.surface === s).map((e) => e.event);
    expect(bySurface('surf-A')).toEqual(['UserPromptSubmit', 'Stop']);
    expect(bySurface('surf-B')).toEqual(['UserPromptSubmit', 'Stop']);
  });

  it('routes a hook fired without the client env by its session', () => {
    const { events } = run(`
bind("surf-A"); fire("pre_llm_call", session_id="s1", user_message="go")
unbind(); fire("pre_tool_call", session_id="s1", tool_name="read_file", tool_call_id="c", args={})
`);
    expect(events.map((e) => [e.event, e.surface])).toEqual([['UserPromptSubmit', 'surf-A'], ['PreToolUse', 'surf-A']]);
  });

  it('reports nothing for a session with no client env (desktop, messaging)', () => {
    const { events } = run(`
bind(None)
fire("pre_llm_call", session_id="d1", user_message="hi")
fire("on_session_end", session_id="d1", completed=True)
`);
    expect(events).toEqual([]);
  });

  it('reports nothing for a client outside wmux', () => {
    const { events } = run(`
_bound["env"] = {"PATH": "x"}
fire("pre_llm_call", session_id="t1", user_message="hi")
`);
    expect(events).toEqual([]);
  });

  it('falls back to the process env on a Hermes without per-session client envs', () => {
    const { events } = run('fire("pre_llm_call", session_id="s1", user_message="hi")', { oldHermes: true });
    expect(events.map((e) => [e.event, e.surface])).toEqual([['UserPromptSubmit', 'surf-GATEWAY']]);
  });

  it('is inert outside wmux on an old Hermes', () => {
    const { events } = run('fire("pre_llm_call", session_id="s1", user_message="hi")', { oldHermes: true, gatewayEnv: {} });
    expect(events).toEqual([]);
  });

  it('keeps a subagent off the main thread, in its parent\'s pane', () => {
    const { events } = run(`
bind("surf-A"); fire("pre_llm_call", session_id="main", user_message="go")
fire("subagent_start", parent_session_id="main", child_session_id="child", child_goal="x")
unbind()
fire("on_session_start", session_id="child", platform="cli")
fire("pre_llm_call", session_id="child", parent_session_id="main", user_message="brief")
fire("pre_tool_call", session_id="child", tool_name="read_file", tool_call_id="c1", args={})
fire("on_session_end", session_id="child", completed=True)
bind("surf-A"); fire("on_session_end", session_id="main", completed=True)
`);
    expect(names(events)).toEqual(['UserPromptSubmit', 'PreToolUse', 'SubagentStop', 'Stop']);
    expect(new Set(events.map((e) => e.surface))).toEqual(new Set(['surf-A']));
    expect(events[1].payload).toMatchObject({ tool_name: 'Read', agent_id: 'child' });
    expect(events[2].payload).toEqual({ agent_id: 'child', agent_type: 'subagent' });
  });

  it('drops tool events after the turn ended (the background review fork)', () => {
    const { events } = run(`
bind("surf-A")
fire("pre_llm_call", session_id="s1", user_message="go")
fire("on_session_end", session_id="s1", completed=True)
fire("pre_tool_call", session_id="s1", tool_name="memory", tool_call_id="m1", args={})
fire("post_tool_call", session_id="s1", tool_name="memory", tool_call_id="m1", args={}, result="")
`);
    expect(names(events)).toEqual(['UserPromptSubmit', 'Stop']);
  });

  it('marks a clarify question as a question', () => {
    const { events } = run('bind("surf-A"); fire("on_human_input_request", kind="clarify", request_id="r", session_id="s", prompt="Which one?")');
    expect(events[0].payload).toEqual({ message: 'Hermes has a question: Which one?', notification_type: 'elicitation_dialog' });
  });
});
