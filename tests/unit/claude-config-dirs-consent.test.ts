import { beforeEach, describe, expect, it, vi } from 'vitest';

// The writers are mocked, as in wsl-claude-hooks-consent.test.ts: what is under
// test is which config dirs the decision reaches, not the files
// (claude-config-dir-writers.test.ts covers those).
vi.mock('../../src/main/claude-context', () => ({
  ensureClaudeContext: vi.fn(), ensureClaudeHooks: vi.fn(), ensureChromeDevtoolsConfig: vi.fn(),
  removeClaudeContext: vi.fn(), removeClaudeHooks: vi.fn(), removeChromeDevtoolsConfig: vi.fn(),
  removeOrchestratorPlugin: vi.fn(),
}));
vi.mock('../../src/main/opencode-context', () => ({
  ensureOpencodeContext: vi.fn(), ensureOpencodePlugin: vi.fn(),
  removeOpencodeContext: vi.fn(), removeOpencodePlugin: vi.fn(),
}));
vi.mock('../../src/main/kiro-context', () => ({ ensureKiroContext: vi.fn(), removeKiroContext: vi.fn() }));
vi.mock('../../src/main/omp-context', () => ({
  ensureOmpContext: vi.fn(), removeOmpContext: vi.fn(), ensureOmpExtension: vi.fn(), removeOmpExtension: vi.fn(),
}));
vi.mock('../../src/main/grok-context', () => ({
  ensureGrokContext: vi.fn(), ensureGrokHooks: vi.fn(), removeGrokContext: vi.fn(), removeGrokHooks: vi.fn(),
}));
vi.mock('../../src/main/agy-context', () => ({ ensureAgyPlugin: vi.fn(), removeAgyPlugin: vi.fn() }));
vi.mock('../../src/main/hermes-context', () => ({ ensureHermesPlugin: vi.fn(), removeHermesPlugin: vi.fn() }));
vi.mock('../../src/main/qwen-context', () => ({
  ensureQwenContext: vi.fn(), ensureQwenHooks: vi.fn(), ensureQwenMcp: vi.fn(),
  removeQwenContext: vi.fn(), removeQwenHooks: vi.fn(), removeQwenMcp: vi.fn(),
}));
vi.mock('../../src/main/pi-context', () => ({
  ensurePiExtension: vi.fn(), removePiExtension: vi.fn(), removePiContext: vi.fn(),
}));
vi.mock('../../src/main/wsl-claude-hooks', () => ({ setWslClaudeHooksWanted: vi.fn() }));

import { applyConsent, type IntegrationDecision } from '../../src/main/agent-integration';
import {
  ensureChromeDevtoolsConfig,
  ensureClaudeContext,
  ensureClaudeHooks,
  removeChromeDevtoolsConfig,
  removeClaudeContext,
  removeClaudeHooks,
} from '../../src/main/claude-context';
import { ensureGrokContext } from '../../src/main/grok-context';

const DIRS = ['/profiles/a', '/profiles/b'];
const installers = [ensureClaudeContext, ensureClaudeHooks, ensureChromeDevtoolsConfig].map((f) => vi.mocked(f));
const removers = [removeClaudeContext, removeClaudeHooks, removeChromeDevtoolsConfig].map((f) => vi.mocked(f));

const consent = (decision: IntegrationDecision, on: boolean) => ({
  decision,
  features: { instructions: on, hooks: on, orchestrator: on, browserMcp: on },
});

const expectCalls = (writers: typeof installers | typeof removers, calls: string[][]) => {
  for (const writer of writers) expect(writer.mock.calls).toEqual(calls);
};

beforeEach(() => vi.clearAllMocks());

describe('the consent gate and extra Claude config dirs', () => {
  it('installs a feature that is on into every dir, the default last', () => {
    applyConsent(consent('granted', true), DIRS);
    expectCalls(installers, [['/profiles/a'], ['/profiles/b'], []]);
    expectCalls(removers, []);
  });

  it('writes the default CLAUDE.md before Grok looks for it', () => {
    applyConsent(consent('granted', true), DIRS);
    const lastClaude = Math.max(...vi.mocked(ensureClaudeContext).mock.invocationCallOrder);
    expect(vi.mocked(ensureGrokContext).mock.invocationCallOrder[0]).toBeGreaterThan(lastClaude);
  });

  it.each([
    ['a feature that is off', consent('granted', false)],
    ['declined', consent('declined', true)],
  ])('removes from the default dir only: %s', (_name, record) => {
    applyConsent(record, DIRS);
    expectCalls(removers, [[]]);
    expectCalls(installers, []);
  });

  it('switches each feature on its own', () => {
    applyConsent({ decision: 'granted', features: { instructions: false, hooks: true, orchestrator: true, browserMcp: false } }, DIRS);
    expect(vi.mocked(ensureClaudeHooks).mock.calls).toEqual([['/profiles/a'], ['/profiles/b'], []]);
    expect(ensureClaudeContext).not.toHaveBeenCalled();
    expect(ensureChromeDevtoolsConfig).not.toHaveBeenCalled();
    expect(removeClaudeHooks).not.toHaveBeenCalled();
    expect(vi.mocked(removeClaudeContext).mock.calls).toEqual([[]]);
    expect(vi.mocked(removeChromeDevtoolsConfig).mock.calls).toEqual([[]]);
  });

  it('neither writes nor removes while the question is unanswered', () => {
    applyConsent(consent('unset', true), DIRS);
    expectCalls(installers, []);
    expectCalls(removers, []);
  });

  it('without dirs calls every writer in the same order as before the dirs', async () => {
    const modules = await Promise.all([
      import('../../src/main/claude-context'),
      import('../../src/main/opencode-context'),
      import('../../src/main/kiro-context'),
      import('../../src/main/omp-context'),
      import('../../src/main/grok-context'),
      import('../../src/main/agy-context'),
      import('../../src/main/qwen-context'),
      import('../../src/main/pi-context'),
      import('../../src/main/wsl-claude-hooks'),
    ]);
    applyConsent(consent('granted', true));
    const calls = modules
      .flatMap((module) => Object.entries(module))
      .flatMap(([name, writer]) => vi.mocked(writer as () => void).mock.invocationCallOrder.map((at) => ({ name, at })))
      .sort((a, b) => a.at - b.at)
      .map(({ name }) => name);
    // Hermes is left out: it is queued on a promise chain, not called in this order.
    expect(calls).toEqual([
      'ensureClaudeContext', 'ensureOpencodeContext', 'ensureKiroContext',
      'ensureOmpContext', 'ensureGrokContext', 'ensureQwenContext',
      'ensureClaudeHooks', 'ensureOmpExtension', 'ensureGrokHooks', 'ensureAgyPlugin', 'ensureQwenHooks',
      'setWslClaudeHooksWanted',
      'removeOrchestratorPlugin', 'ensureOpencodePlugin',
      'ensureChromeDevtoolsConfig', 'ensureQwenMcp',
      'ensurePiExtension', 'removePiContext',
    ]);
  });

  it('without dirs touches the default dir only, once per feature', () => {
    applyConsent(consent('granted', true));
    expectCalls(installers, [[]]);
    expectCalls(removers, []);
    vi.clearAllMocks();
    applyConsent(consent('declined', true));
    expectCalls(installers, []);
    expectCalls(removers, [[]]);
  });
});
