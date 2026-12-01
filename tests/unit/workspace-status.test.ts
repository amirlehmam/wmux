import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { en } from '../../src/renderer/i18n/locales/en';
import { fr } from '../../src/renderer/i18n/locales/fr';

import { mergedAgentSignals, resolveStatusText, stateDotClassFor, statusClassFor, StatusTextInputs } from '../../src/renderer/components/Sidebar/workspace-status';
import { agentsForWorkspace } from '../../src/renderer/store/agent-view';
import { rollupAgents } from '../../src/renderer/store/agent-rollup';
import type { SplitNode } from '../../src/shared/types';

/** The component passes the real translator; the fallback text is what we assert on. */
const t = ((_key: string, fallback?: string) => fallback ?? _key) as never;

function inputs(over: Partial<StatusTextInputs> = {}): StatusTextInputs {
  return {
    runningAgentCount: 0,
    sessionCount: 0,
    workingSessions: 0,
    blockedSessions: 0,
    currentToolLabel: null,
    ...over,
  };
}

describe('resolveStatusText — declared work outranks the shell', () => {
  // The regression. One agent pane, which has DECLARED runDepth>0 over the
  // pipe, mid-turn. No tool label is live because PostToolUse only fires when a
  // tool FINISHES — during a stretch of thinking, or one slow tool, the label's
  // freshness window lapses while the turn is very much still running.
  //
  // `workingSessions` used to be consulted ONLY inside the `sessionCount >= 2`
  // branch, so a single session fell past it, past the null tool label, past
  // the idle claim (none here),
  // and landed on the shell's own state. A shell reporting idle (the Claude
  // Code TUI is not a "running command") then rendered the row "Idle" while the
  // agent worked — the authoritative signal computed, then dropped.
  it('a single working session is not reported as Idle by the shell state', () => {
    const s = inputs({ sessionCount: 1, workingSessions: 1, shellState: 'idle' });
    expect(resolveStatusText(s, t)).toBe('Running…');
  });

  it('holds even when the shell says nothing at all', () => {
    const s = inputs({ sessionCount: 1, workingSessions: 1 });
    expect(resolveStatusText(s, t)).toBe('Running…');
  });

  it('a live tool label is kept — it is strictly more informative', () => {
    const s = inputs({
      sessionCount: 1, workingSessions: 1, currentToolLabel: 'Reading file...', shellState: 'idle',
    });
    expect(resolveStatusText(s, t)).toBe('Reading file...');
  });

  it('a done notification still wins once the session stops working', () => {
    const s = inputs({ sessionCount: 1, workingSessions: 0, shellState: 'idle', notificationText: 'build ok' });
    expect(resolveStatusText(s, t)).toBe('Done: build ok');
  });
});

describe('resolveStatusText — active subagents exclude completed history', () => {
  it('updates the title as five agents finish, retaining their completion records', () => {
    const now = 1_000_000;
    const tree = {
      type: 'leaf', paneId: 'pane-roster',
      surfaces: [{ id: 'surf-roster', type: 'terminal' }], activeSurfaceIndex: 0,
    } as SplitNode;
    const agents = Array.from({ length: 5 }, (_, i) => ({
      id: `child-${i}`, name: `child-${i}`, toolUses: 0, tokens: '',
      done: false, touchedAt: now,
    }));
    const activity = { 'surf-roster': { agents, lastUpdate: now } };
    for (const [finished, expected] of [
      [0, 'Orchestrating · 5 agents'],
      [2, 'Orchestrating · 3 agents'],
      [4, 'Orchestrating · 1 agent'],
      [5, 'Idle'],
    ] as const) {
      agents.forEach((agent, i) => { agent.done = i < finished; });
      const view = agentsForWorkspace(tree, activity, new Map(), now);
      expect(resolveStatusText(inputs({
        runningAgentCount: view.running, agentCounts: counts({ idle: 1 }),
      }), t)).toBe(expected);
    }
    expect(agentsForWorkspace(tree, activity, new Map(), now).total).toBe(5);
  });
});

// Issue #483: one pane, one subagent, read through the same rollup and agent
// view the row uses. "Needs you" wins over a running subagent, and a finished
// one leaves the agent's own state.
describe('resolveStatusText — the pane\'s own state against its subagents (#483)', () => {
  const now = 2_000_000;
  const tree = {
    type: 'leaf', paneId: 'pane-483',
    surfaces: [{ id: 'surf-483', type: 'terminal' }], activeSurfaceIndex: 0,
  } as SplitNode;
  const ws = { id: 'ws-483', title: 'w', splitTree: tree } as never;

  function rowText(state: 'blocked' | 'idle' | 'working', subagentDone: boolean): string {
    const activity = { 'surf-483': { agents: [{ id: 'a1', name: 'general-purpose', toolUses: 1, tokens: '', done: subagentDone, touchedAt: now }], lastUpdate: now } };
    const view = agentsForWorkspace(tree, activity, new Map(), now);
    const rollup = rollupAgents([ws], { 'surf-483': { state, updatedAt: now } }, now);
    const agentCounts = rollup.byWorkspace['ws-483'];
    return resolveStatusText(inputs({
      agentCounts,
      runningAgentCount: view.running,
      sessionCount: 1,
      workingSessions: agentCounts.working,
      blockedSessions: agentCounts.blocked,
    }), t);
  }

  it('"Needs you" outranks a subagent still running', () => {
    expect(rowText('blocked', false)).toBe('Needs you');
  });

  it('a finished subagent leaves the pane reading its own state', () => {
    expect(rowText('idle', true)).toBe('Idle');
    expect(rowText('blocked', true)).toBe('Needs you');
  });
});

describe('resolveStatusText — established precedence is unchanged', () => {
  it('a manual override beats everything', () => {
    expect(resolveStatusText(inputs({ statusOverride: 'idle', sessionCount: 1, workingSessions: 1 }), t)).toBe('Idle');
    expect(resolveStatusText(inputs({ statusOverride: 'running' }), t)).toBe('Running');
  });

  it('a blocked pane outranks a working one — it is the thing needing the user', () => {
    const s = inputs({ sessionCount: 2, workingSessions: 1, blockedSessions: 1 });
    expect(resolveStatusText(s, t)).toBe('Needs you');
    expect(resolveStatusText({ ...s, blockedSessions: 3 }, t)).toBe('Needs you · 3');
  });

  it('orchestration summary outranks the session summary', () => {
    const s = inputs({ runningAgentCount: 3, sessionCount: 1, workingSessions: 1 });
    expect(resolveStatusText(s, t)).toBe('Orchestrating · 3 agents');
  });

  it('multiple sessions still summarize rather than showing one row Running', () => {
    expect(resolveStatusText(inputs({ sessionCount: 3, workingSessions: 2 }), t))
      .toBe('2/3 running');
    // Every session stopped — the summary is the authority, not the shell.
    expect(resolveStatusText(inputs({ sessionCount: 3, workingSessions: 0, shellState: 'running' }), t))
      .toBe('Idle');
  });

  it('an idle claim stops a busy shell from reading as Running', () => {
    const s = inputs({ sessionCount: 1, workingSessions: 0, agentCounts: counts({ idle: 1 }), shellState: 'running' });
    expect(resolveStatusText(s, t)).toBe('Idle');
  });

  it('falls back to the shell when no session is tracked at all', () => {
    expect(resolveStatusText(inputs({ shellState: 'running' }), t)).toBe('Running');
    expect(resolveStatusText(inputs({ shellState: 'interrupted' }), t)).toBe('Interrupted');
    expect(resolveStatusText(inputs(), t)).toBe('Idle');
  });
});

describe('statusClassFor — the colour must not contradict the words', () => {
  // The two chains are written out separately and drifted apart once already.
  // A single working session used to render "Idle" in text AND the `--done`
  // style in colour; both had `workingSessions` gated behind `sessionCount>=2`.
  it('a single working session is styled working, not done', () => {
    const s = inputs({ sessionCount: 1, workingSessions: 1, shellState: 'idle' });
    expect(statusClassFor(s)).toBe('workspace-row__status--working');
  });

  it('never says Running… while painting an idle/done colour', () => {
    const cases: StatusTextInputs[] = [
      inputs({ sessionCount: 1, workingSessions: 1, shellState: 'idle' }),
      inputs({ sessionCount: 1, workingSessions: 1 }),
      inputs({ sessionCount: 1, workingSessions: 1, shellState: 'running' }),
      inputs({ sessionCount: 2, workingSessions: 1, shellState: 'idle' }),
    ];
    for (const s of cases) {
      const text = resolveStatusText(s, t);
      const cls = statusClassFor(s);
      expect({ text, cls }).toMatchObject({ cls: 'workspace-row__status--working' });
      expect(text).not.toBe('Idle');
    }
  });

  it('blocked is its own colour, outranking a concurrent run', () => {
    expect(statusClassFor(inputs({ sessionCount: 2, workingSessions: 1, blockedSessions: 1 })))
      .toBe('workspace-row__status--blocked');
  });

  it('an idle session with a busy shell stays idle, not running', () => {
    const s = inputs({ sessionCount: 1, workingSessions: 0, agentCounts: counts({ idle: 1 }), shellState: 'running' });
    expect(statusClassFor(s)).toBe('workspace-row__status--idle');
    expect(resolveStatusText(s, t)).toBe('Idle');
  });

  it('with no session tracked the shell still drives the colour', () => {
    expect(statusClassFor(inputs({ shellState: 'running' }))).toBe('workspace-row__status--running');
    expect(statusClassFor(inputs({ shellState: 'interrupted' }))).toBe('workspace-row__status--interrupted');
    expect(statusClassFor(inputs({ shellState: 'idle' }))).toBe('workspace-row__status--done');
    expect(statusClassFor(inputs())).toBe('workspace-row__status--idle');
  });
});

/** A roster slice. Absent kinds are 0, exactly as rollupAgents reports them. */
function counts(over: Partial<{ blocked: number; question: number; working: number; idle: number; unknown: number }> = {}) {
  const c = { blocked: 0, question: 0, working: 0, idle: 0, unknown: 0, ...over };
  return { ...c, total: c.blocked + c.question + c.working + c.idle + c.unknown };
}

describe('mergedAgentSignals — the roster joins the older signals (issue #235)', () => {
  it('a detected working agent is enough on its own', () => {
    // The reported bug: Claude over ssh+tmux reports no hooks to this machine,
    // so every session-derived count is 0 and the row fell through to 'Idle'
    // while the roster banner beside it said the agent was working.
    const s = inputs({ agentCounts: counts({ working: 1 }), shellState: 'idle' });
    expect(resolveStatusText(s, t)).toBe('Running…');
    expect(statusClassFor(s)).toBe('workspace-row__status--working');
    expect(stateDotClassFor(s, false)).toBe('workspace-row__state-dot--running');
  });

  it('a detected blocker outranks detected work, and carries its count', () => {
    const s = inputs({ agentCounts: counts({ blocked: 2, working: 1 }) });
    expect(resolveStatusText(s, t)).toBe('Needs you · 2');
    expect(statusClassFor(s)).toBe('workspace-row__status--blocked');
    expect(stateDotClassFor(s, true)).toBe('workspace-row__state-dot--blocked');
  });

  it('unknown contributes nothing — absence of a claim is not a claim', () => {
    // The whole roster is agents that exist and have said nothing. Every chain
    // must land exactly where it would with no roster at all (issue #128).
    const silent = inputs({ agentCounts: counts({ unknown: 3 }), shellState: 'running' });
    const none = inputs({ shellState: 'running' });
    expect(resolveStatusText(silent, t)).toBe(resolveStatusText(none, t));
    expect(statusClassFor(silent)).toBe(statusClassFor(none));
    expect(stateDotClassFor(silent, false)).toBe(stateDotClassFor(none, false));
    expect(resolveStatusText(silent, t)).toBe('Running');
  });

  it('a live tool label still outranks a bare working count', () => {
    // Priority 1 must survive the merge: "Reading file…" says more than
    // "Running…", so the roster agreeing that work is happening must not
    // coarsen the line.
    const s = inputs({ agentCounts: counts({ working: 1 }), currentToolLabel: 'Reading file…' });
    expect(resolveStatusText(s, t)).toBe('Reading file…');
  });

  it('a manual override still wins over everything the roster saw', () => {
    const s = inputs({ statusOverride: 'idle', agentCounts: counts({ blocked: 1 }) });
    expect(resolveStatusText(s, t)).toBe('Idle');
    expect(statusClassFor(s)).toBe('workspace-row__status--idle');
    expect(stateDotClassFor(s, true)).toBe('workspace-row__state-dot--idle');
  });

  it('the multi-session summary is clamped to the sessions it can name', () => {
    // The roster can see agents this workspace has no tracked SESSION for.
    // "3/2 running" reads as a bug rather than as detection working.
    const s = inputs({ sessionCount: 2, workingSessions: 0, agentCounts: counts({ working: 3 }) });
    expect(resolveStatusText(s, t)).toBe('2/2 running');
  });

  it('takes the larger of the two sources rather than either alone', () => {
    const s = inputs({ blockedSessions: 1, workingSessions: 2, agentCounts: counts({ blocked: 3, working: 1 }) });
    expect(mergedAgentSignals(s)).toEqual({ blocked: 3, working: 2, idle: false });
  });

  it('only a roster idle claim reads as idle', () => {
    expect(mergedAgentSignals(inputs({ agentCounts: counts({ idle: 1 }) })).idle).toBe(true);
    expect(mergedAgentSignals(inputs()).idle).toBe(false);
    expect(mergedAgentSignals(inputs({ agentCounts: counts({ unknown: 2 }) })).idle).toBe(false);
  });

  it('no roster at all behaves as it always did', () => {
    expect(mergedAgentSignals(inputs({ blockedSessions: 1, workingSessions: 2 })))
      .toEqual({ blocked: 1, working: 2, idle: false });
  });
});

describe('a current question is its own workspace state', () => {
  const asking = () => inputs({ agentCounts: counts({ question: 1 }), shellState: 'idle' });

  it('reads as a question across the text, the colour class and the dot — not Idle, not Needs you', () => {
    expect(resolveStatusText(asking(), t)).toBe('Question for you');
    expect(statusClassFor(asking())).toBe('workspace-row__status--question');
    expect(stateDotClassFor(asking(), false)).toBe('workspace-row__state-dot--question');
  });

  it('a permission prompt in the same workspace still outranks it', () => {
    const s = inputs({ agentCounts: counts({ blocked: 1, question: 1 }) });
    expect(resolveStatusText(s, t)).toBe('Needs you');
    expect(statusClassFor(s)).toBe('workspace-row__status--blocked');
  });
});

// A class name the chains return and no stylesheet defines is a state the user
// cannot see: the row renders, in the default colour, exactly like Idle.
describe('the question state is actually drawn', () => {
  const css = (name: string) =>
    fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'styles', name), 'utf8');
  const asking = () => inputs({ agentCounts: counts({ question: 1 }), shellState: 'idle' });

  it('the sidebar stylesheet defines the status and dot classes the chains return', () => {
    const sidebar = css('sidebar.css');
    expect(sidebar).toContain(`.${statusClassFor(asking())} {`);
    expect(sidebar).toContain(`.${stateDotClassFor(asking(), false)} {`);
  });

  it('the tab bar marks a tab whose agent is asking a question', () => {
    expect(css('splitpane.css')).toContain(".surface-tab[data-agent-state='question']::before");
  });

  it('is its own colour, not the permission prompt\'s and not the working one', () => {
    const sidebar = css('sidebar.css');
    const rule = (cls: string) => sidebar.slice(sidebar.indexOf(`.${cls} {`)).split('}')[0];
    const question = rule('workspace-row__status--question');
    expect(question).toContain('var(--ui-agent-question');
    expect(question).not.toContain('--ui-agent-blocked');
    expect(rule('workspace-row__status--blocked')).not.toContain('--ui-agent-question');
  });

  it('has a French label', () => {
    expect(fr['workspaceRow.question']).toBe('Question pour vous');
    expect(en['workspaceRow.question']).toBe('Question for you');
  });
});
