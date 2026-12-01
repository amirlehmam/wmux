import { describe, it, expect, vi, beforeEach } from 'vitest';

const sendMock = vi.fn();
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: sendMock } }],
  },
}));

import {
  observePtyData, getActivity, clearActivity, markSubagentStop, markAllAgentsDone,
  reportSubagent, endDeclaredSubagents, sanitizeSubagentText, endBackgroundTasks,
} from '../../src/main/claude-observer';
import { agentsForWorkspace, DECLARED_SUBAGENT_TTL_MS } from '../../src/renderer/store/agent-view';
import { SplitNode, SurfaceId, PaneId } from '../../src/shared/types';

// Issue #272: a background subagent kept working after its parent's turn ended,
// and the pane read "Idle". Declared subagents (hook agent_id, or
// `wmux report-subagent`) own their own lifecycle.
const surf = 'surf-sub-1' as SurfaceId;

function tree(): SplitNode {
  return { type: 'leaf', paneId: 'pane-1' as PaneId, surfaces: [{ id: surf, type: 'terminal' }], activeSurfaceIndex: 0 } as unknown as SplitNode;
}

function lines(now = Date.now()) {
  return agentsForWorkspace(tree(), { [surf]: getActivity(surf) as any }, new Map(), now);
}

describe('declared subagents (#272)', () => {
  beforeEach(() => { sendMock.mockClear(); clearActivity(surf); });

  it('the parent Stop does not end a declared background subagent', () => {
    reportSubagent(surf, { id: 'a1', name: 'planner', detail: 'calling create_file' });
    markAllAgentsDone(surf);
    const view = lines();
    expect(view.running).toBe(1);
    expect(view.lines[0]).toMatchObject({ name: 'planner', detail: 'calling create_file', done: false });
  });

  it('its own stop ends exactly that subagent', () => {
    reportSubagent(surf, { id: 'a1', name: 'planner' });
    reportSubagent(surf, { id: 'a2', name: 'Explore' });
    reportSubagent(surf, { id: 'a1', done: true });
    const agents = getActivity(surf)!.agents;
    expect(agents.find(a => a.id === 'a1')!.done).toBe(true);
    expect(agents.find(a => a.id === 'a2')!.done).toBe(false);
  });

  it('an id-less SubagentStop never finishes a declared subagent', () => {
    reportSubagent(surf, { id: 'a1', name: 'planner' });
    markSubagentStop(surf);
    expect(getActivity(surf)!.agents[0].done).toBe(false);
  });

  it('counts tool uses and shows the latest tool', () => {
    reportSubagent(surf, { id: 'a1', name: 'general-purpose' });
    reportSubagent(surf, { id: 'a1', detail: 'Read', toolUse: true });
    reportSubagent(surf, { id: 'a1', detail: 'Bash', toolUse: true });
    expect(lines().lines[0].detail).toBe('⚒2 · Bash');
  });

  it('a finish for an agent never seen starting draws nothing', () => {
    expect(reportSubagent(surf, { id: 'ghost', done: true })).toBe(false);
    expect(getActivity(surf)?.agents ?? []).toHaveLength(0);
  });

  it('rejects an empty id', () => {
    expect(reportSubagent(surf, { id: '  ' })).toBe(false);
  });

  it('SessionEnd ends every declared subagent', () => {
    reportSubagent(surf, { id: 'a1' });
    reportSubagent(surf, { id: 'a2' });
    endDeclaredSubagents(surf);
    expect(getActivity(surf)!.agents.every(a => a.done)).toBe(true);
  });

  it('a screen repaint ("Running N agents") does not wipe declared subagents', () => {
    reportSubagent(surf, { id: 'a1', name: 'planner' });
    observePtyData(surf, 'Running 2 agents\n');
    expect(getActivity(surf)!.agents.map(a => a.id)).toEqual(['a1']);
  });

  it('declared lines replace screen-parsed ones for the same pane', () => {
    observePtyData(surf, '├─ Research the repo · 2 tool uses · 3k tokens\n');
    reportSubagent(surf, { id: 'a1', name: 'Explore' });
    expect(lines().lines.map(l => l.name)).toEqual(['Explore']);
  });

  it('a running subagent silent past the TTL is not drawn', () => {
    reportSubagent(surf, { id: 'a1', name: 'planner' });
    const later = Date.now() + DECLARED_SUBAGENT_TTL_MS + 1;
    expect(lines(later).running).toBe(0);
  });
});

// Issue #464: Claude Code fires no SubagentStart and no SubagentStop for some
// built-in subagents (`web-fetch`). Their line exists only because their tool
// events carry an agent_id, and nothing ended it before the session did.
describe('subagents that skip the lifecycle hooks (#464)', () => {
  beforeEach(() => { sendMock.mockClear(); clearActivity(surf); });

  it('the parent Stop ends a line that only tool events created', () => {
    reportSubagent(surf, { id: 'w1', name: 'web-fetch', detail: 'WebFetch', toolUse: true, inferred: true });
    expect(lines().running).toBe(1);
    markAllAgentsDone(surf);
    expect(lines().running).toBe(0);
  });

  it('a SubagentStart, even a late one, hands the line back to its own stop', () => {
    reportSubagent(surf, { id: 'b1', name: 'planner', toolUse: true, inferred: true });
    reportSubagent(surf, { id: 'b1', name: 'planner', done: false, inferred: false });
    reportSubagent(surf, { id: 'b1', toolUse: true, inferred: true });
    markAllAgentsDone(surf);
    expect(lines().running).toBe(1);
  });

  it('a tool event on an announced subagent never makes it inferred', () => {
    reportSubagent(surf, { id: 'b1', name: 'planner', done: false, inferred: false });
    reportSubagent(surf, { id: 'b1', toolUse: true, inferred: true });
    markAllAgentsDone(surf);
    expect(lines().running).toBe(1);
  });

  it('a late tool event revives an inferred line, never an announced one', () => {
    reportSubagent(surf, { id: 'w1', name: 'web-fetch', toolUse: true, inferred: true });
    reportSubagent(surf, { id: 'w1', done: true });
    reportSubagent(surf, { id: 'w1', toolUse: true, inferred: true });
    expect(getActivity(surf)!.agents[0].done).toBe(false);

    reportSubagent(surf, { id: 'b1', name: 'planner', done: false, inferred: false });
    reportSubagent(surf, { id: 'b1', done: true });
    reportSubagent(surf, { id: 'b1', toolUse: true, inferred: true });
    expect(getActivity(surf)!.agents.find(a => a.id === 'b1')!.done).toBe(true);
  });

  it('a subagent declared over the pipe is not ended by the parent Stop', () => {
    reportSubagent(surf, { id: 'p1', name: 'reviewer' });
    markAllAgentsDone(surf);
    expect(lines().running).toBe(1);
  });
});

// Issue #483: the row read "Orchestrating · 1 agent" for the rest of the session
// after its subagent had finished. Every hook is its own process racing to the
// pipe, and the async ones (SubagentStart, PreToolUse) can land after the stop
// they preceded — slower still through WSL interop. Arrival order reopened lines.
describe('subagent reports are ordered by when the hook fired (#483)', () => {
  beforeEach(() => { sendMock.mockClear(); clearActivity(surf); });

  it('a SubagentStart that lands after its own stop does not reopen the line', () => {
    reportSubagent(surf, { id: 'x1', name: 'general-purpose', toolUse: true, inferred: true, at: 100 });
    reportSubagent(surf, { id: 'x1', done: true, at: 300 });
    reportSubagent(surf, { id: 'x1', name: 'general-purpose', done: false, inferred: false, at: 50 });
    expect(lines().running).toBe(0);
  });

  it('a tool event fired before the stop does not revive the line', () => {
    reportSubagent(surf, { id: 'x1', name: 'web-fetch', toolUse: true, inferred: true, at: 100 });
    reportSubagent(surf, { id: 'x1', done: true, at: 300 });
    reportSubagent(surf, { id: 'x1', toolUse: true, inferred: true, at: 250 });
    expect(lines().running).toBe(0);
    // One fired after the stop is new work, as #464 intends.
    reportSubagent(surf, { id: 'x1', toolUse: true, inferred: true, at: 400 });
    expect(lines().running).toBe(1);
  });

  it('a tool event fired before the parent Stop does not revive what the Stop ended', () => {
    reportSubagent(surf, { id: 'w1', name: 'web-fetch', toolUse: true, inferred: true, at: 100 });
    markAllAgentsDone(surf, 200);
    reportSubagent(surf, { id: 'w1', toolUse: true, inferred: true, at: 150 });
    expect(lines().running).toBe(0);
  });

  it('reports without a stamp keep the arrival order (wmux report-subagent)', () => {
    reportSubagent(surf, { id: 'p1', name: 'reviewer' });
    reportSubagent(surf, { id: 'p1', done: true });
    reportSubagent(surf, { id: 'p1', done: false });
    expect(lines().running).toBe(1);
  });
});

// The parent is told a background subagent finished through the same
// <task-notification> as a background shell, and its <task-id> is the agent id.
describe('the parent learning a background task ended (#483)', () => {
  beforeEach(() => { sendMock.mockClear(); clearActivity(surf); });

  it('ends the subagent line the notification names', () => {
    reportSubagent(surf, { id: 'a5ce', name: 'general-purpose', done: false, inferred: false });
    endBackgroundTasks(surf, ['a5ce']);
    expect(lines().running).toBe(0);
  });

  it('ends a background shell as before, and touches nothing it does not name', () => {
    reportSubagent(surf, { id: 'shell:b1', name: 'shell', kind: 'shell', done: false });
    reportSubagent(surf, { id: 'other', name: 'planner' });
    endBackgroundTasks(surf, ['b1']);
    const agents = getActivity(surf)!.agents;
    expect(agents.find(a => a.id === 'shell:b1')!.done).toBe(true);
    expect(agents.find(a => a.id === 'other')!.done).toBe(false);
  });
});

describe('sanitizeSubagentText', () => {
  it('strips controls and bidi overrides, collapses whitespace, caps length', () => {
    expect(sanitizeSubagentText('  a\x1b[31m\tb‮c  ', 64)).toBe('a [31m b c');
    expect(sanitizeSubagentText('abcdef', 3)).toBe('abc');
    expect(sanitizeSubagentText('ab  cd', 3)).toBe('ab');
    expect(sanitizeSubagentText(42, 10)).toBe('');
  });
});
