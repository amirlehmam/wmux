/**
 * Declared agent state per surface (issue #128).
 *
 * wmux already infers "is this agent busy?" two ways, and both are guesses:
 *   - claude-observer.ts scrapes the Claude Code TUI with regexes
 *   - claude-session-view.ts calls a surface `working` while a hook/observer
 *     signal is younger than 5s, and `idle` once it goes quiet
 *
 * That inference cannot represent the one state that actually matters: an agent
 * PARKED ON A HUMAN. A permission prompt makes the agent go silent, so after the
 * 5s window it decays to `idle` — indistinguishable from a finished turn. With
 * ten panes open, the pane that needs you looks exactly like the nine that don't.
 *
 * This module holds *declared* state instead: the agent (or a hook acting for
 * it) states what it is doing, and wmux stores it verbatim. No screen scraping,
 * no timing heuristic. The transport is the existing V2 pipe — wmux already
 * injects WMUX=1 / WMUX_SURFACE_ID / WMUX_PIPE / WMUX_PIPE_TOKEN into every
 * spawned shell, which is herdr's three-env-var activation plus authentication.
 *
 * Two facts, three states — `blocked` and a run refcount:
 *   awaitingHuman        -> 'blocked'
 *   runDepth > 0         -> 'working'
 *   otherwise            -> 'idle'
 * Never reported / released -> 'unknown' (absent from the map).
 *
 * runDepth is a refcount, not a boolean, so nested subagents don't let an inner
 * completion clear the outer run.
 */

import { BrowserWindow } from 'electron';
import { IPC_CHANNELS, SurfaceId } from '../shared/types';
import { isValidClaudeSessionId, normalizeClaudeConfigDir } from './claude-resume';
import { isValidCodexSessionId } from './codex-resume';
import { isValidOpencodeSessionId } from './opencode-resume';
import { isValidAgyConversationId } from './agy-resume';
import { isValidQwenSessionId } from './qwen-resume';
import { isValidOmpSessionId } from './omp-resume';
import { isValidPiSessionFile } from './pi-resume';
import { resolveWireChoiceId } from '../shared/remote-console-protocol';

export type AgentRunState = 'blocked' | 'working' | 'idle' | 'unknown';

/**
 * One answer a blocked agent will accept (issue #128, the back-channel).
 *
 * The agent declares BOTH the human-readable label and the exact bytes that
 * pick it. wmux deliberately does not know how to answer a Claude Code
 * permission prompt, an OpenCode menu, or anyone's custom TUI — it is a relay,
 * not an interpreter. That is the same reasoning that made `blocked` a declared
 * fact rather than a scraped one: the moment wmux guesses at another program's
 * interface, it acquires a dependency on that interface not changing, and the
 * failure lands silently on the user.
 *
 * `key` goes through the same name table as `surface.send_key` ("enter", "1",
 * "esc", …); `text` is written literally. A choice carrying neither is
 * unanswerable and is rejected at report time — a button that cannot do
 * anything is worse than no button.
 */
export interface AgentChoice {
  /** Stable id the answer refers to. */
  id: string;
  /** What the human reads. */
  label: string;
  /** Key name to send, in the `surface.send_key` vocabulary. */
  key?: string;
  /** Literal text to send, as an alternative to `key`. */
  text?: string;
  /** Picked by an answer that names no choice. */
  isDefault?: boolean;
}

export interface AgentMetadata {
  model?: string;
  /** Percentage of the context window consumed, 0-100. */
  contextPct?: number;
  tokens?: string;
  /** Wall-clock ms after which these values are stale and must not be shown. */
  expiresAt?: number;
}

export interface AgentStateRecord {
  surfaceId: SurfaceId;
  state: AgentRunState;
  /** True while the agent is parked on a human (permission, question, menu). */
  awaitingHuman: boolean;
  /** Nested run refcount — >0 means a turn is in flight. */
  runDepth: number;
  /** What the agent is waiting for, when it told us. */
  blockedReason: string | null;
  /**
   * The answers the agent will accept, when it declared them (issue #128).
   * Empty means "blocked, but wmux has no way to answer from outside" — still
   * a useful signal, just not an actionable one.
   */
  choices: AgentChoice[];
  /**
   * When an answer was last relayed into the pane, or null.
   *
   * Kept so the UI can say "sent — waiting for the agent" rather than either
   * pretending the prompt is gone or offering the buttons again. It is
   * deliberately NOT a state: see answerAgent for why answering does not clear
   * `awaitingHuman`.
   */
  answeredAt: number | null;
  /** Resumable session handle (a file/id), not a PID — survives a restart. */
  sessionId: string | null;
  sessionProvider?: AgentSessionProvider;
  /**
   * Where the session's transcript lives when it is not on Windows: `wsl` for
   * Claude running inside a WSL pane (#428), whose transcript is in the distro.
   */
  sessionHost?: AgentSessionHost;
  /**
   * The `CLAUDE_CONFIG_DIR` the Claude session ran under, absent for the default.
   * Every session report sets or clears it, so a report without one (an older
   * hook, `pane.report_agent_session`) clears it, as with `sessionHost`. It also
   * goes out over the pipe in `pane.agent_state`, only when present.
   */
  sessionConfigDir?: string;
  /** Session capture alone says nothing about the agent's activity. */
  sessionOnly?: boolean;
  metadata: AgentMetadata;
  /** Highest `seq` accepted so far — replays and retries are dropped. */
  lastSeq: number;
  /**
   * Wall-clock of the newest hook-sourced report accepted for this surface.
   *
   * Separate from `lastSeq` on purpose: `seq` is a public CLI concept a reporter
   * chooses for itself (`wmux report-agent --seq N`), typically a small counter.
   * Feeding epoch-millisecond stamps into the same gate would permanently starve
   * any reporter using 1, 2, 3 on the same pane.
   */
  lastHookAt: number;
  updatedAt: number;
  /**
   * When this pane became parked on a human, or null when it is not.
   *
   * Deliberately NOT derived from `updatedAt`: that field moves on every
   * accepted report, including metadata-only ones, and a blocked agent goes on
   * sending token counts while it waits. Ordering a "who needs me?" queue by
   * `updatedAt` would sink the longest-waiting agent to the bottom precisely
   * because it is the chattiest — the opposite of the intended answer.
   */
  blockedSince: number | null;
  /**
   * Which question the pane is asking (#254). Bumped on every new blocked
   * episode and whenever the reason or the declared answers change while
   * blocked, so an answer can name the prompt it was chosen for. Agents reuse
   * ids like `yes`/`no` across prompts: without this, a late or resent tap on
   * "Run tests?" answers "Drop the prod table?" if that is what is asked now.
   * Unique across surfaces (one counter), never 0.
   */
  promptId: number;
  /** What the current prompt's answers were declared as, to tell a re-declaration from a new question. */
  choicesSig: string;
  /**
   * Who raised the current block (#399): `hook` when wmux inferred it from a
   * Claude Code `Notification`, `declared` when the agent said so itself
   * (`wmux report-agent --blocked`), null when not blocked.
   *
   * Only a `hook` block may be retracted by hook evidence that the agent moved
   * past its prompt (`clearHookBlock`). A declared block is the agent's own
   * claim and only the agent, the human, or the turn ending may retract it; it
   * also wins over a hook re-report of the same block, never the reverse.
   */
  blockSource: 'hook' | 'declared' | null;
  /**
   * When the human last typed something that answers a prompt into this pane
   * (#399), 0 for never. A hook block FIRED before this moment is already
   * answered: see the race note in reportAgent.
   */
  lastAnswerInputAt: number;
}

let promptCounter = 0;

/** A fresh prompt identity for `record`. */
function bumpPrompt(record: AgentStateRecord): void {
  promptCounter += 1;
  record.promptId = promptCounter;
}

/** Metadata with no explicit TTL is trusted this long before it stops being shown. */
export const DEFAULT_METADATA_TTL_MS = 60_000;

/** Longest a `working` claim is trusted without any further report. */
export const WORKING_TRUST_MS = 15 * 60_000;

const records = new Map<SurfaceId, AgentStateRecord>();
// Distinguish a restored session still starting from one deliberately ended.
const releasedSessions = new Set<SurfaceId>();
export function wasAgentReleased(surfaceId: SurfaceId): boolean { return releasedSessions.has(surfaceId); }
const sessionListeners = new Set<() => void>();
export function onAgentSessionChanged(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => { sessionListeners.delete(listener); };
}
function notifySessionChanged(): void {
  for (const listener of sessionListeners) {
    try { listener(); } catch { /* observers must not fail a session report */ }
  }
}

/** Guards against a hostile or buggy reporter growing the map without bound. */
const MAX_TRACKED_SURFACES = 256;

/**
 * Handles whose pane lost its process while the agent still held them.
 *
 * A PTY that dies under a live agent is not the user leaving the conversation.
 * An agent that quits on its own releases first (Claude's SessionEnd, the Codex
 * launcher, the OpenCode plugin), so a pane that reaches `clearAgentState` still
 * holding a handle had its process killed from outside: a Microsoft Store update
 * of PowerShell terminates every packaged `pwsh.exe` at once, and so does a
 * cleanup script or a crash. The run state goes, because it describes a dead
 * process. The handle stays, so the next restore reopens the conversation
 * instead of a bare shell in every tab that was working.
 */
interface OrphanedSession {
  provider: AgentSessionProvider;
  sessionId: string;
  host?: AgentSessionHost;
  configDir?: string;
}
const orphanedSessions = new Map<SurfaceId, OrphanedSession>();
export function orphanedSession(surfaceId: SurfaceId): OrphanedSession | undefined {
  return orphanedSessions.get(surfaceId);
}

/**
 * Where the handle this surface holds (live, or orphaned by a dead PTY) keeps
 * its transcript: `wsl`, or undefined for Windows. Read at save time next to
 * the handle itself, so the two always describe the same session.
 */
export function agentSessionHost(surfaceId: SurfaceId): AgentSessionHost | undefined {
  const record = records.get(surfaceId);
  if (record?.sessionId) return record.sessionHost;
  return orphanedSessions.get(surfaceId)?.host;
}

/** The config dir of that same handle, undefined for the default one. */
export function agentSessionConfigDir(surfaceId: SurfaceId): string | undefined {
  const record = records.get(surfaceId);
  if (record?.sessionId) return record.sessionConfigDir;
  return orphanedSessions.get(surfaceId)?.configDir;
}

function blank(surfaceId: SurfaceId): AgentStateRecord {
  return {
    surfaceId,
    state: 'unknown',
    awaitingHuman: false,
    runDepth: 0,
    blockedReason: null,
    choices: [],
    answeredAt: null,
    sessionId: null,
    metadata: {},
    lastSeq: 0,
    lastHookAt: 0,
    updatedAt: Date.now(),
    blockedSince: null,
    promptId: 0,
    choicesSig: '',
    blockSource: null,
    lastAnswerInputAt: 0,
  };
}

function getOrCreate(surfaceId: SurfaceId): AgentStateRecord {
  let record = records.get(surfaceId);
  if (!record) {
    if (records.size >= MAX_TRACKED_SURFACES) {
      // Evict the least recently updated entry rather than refusing new ones —
      // a live pane matters more than a stale one.
      let oldest: AgentStateRecord | null = null;
      for (const candidate of records.values()) {
        if (!oldest || candidate.updatedAt < oldest.updatedAt) oldest = candidate;
      }
      if (oldest) records.delete(oldest.surfaceId);
    }
    record = blank(surfaceId);
    records.set(surfaceId, record);
  }
  return record;
}

/**
 * Monotonic sequence gate. Reporters stamp every message with an increasing
 * `seq`; wmux drops anything it has already seen. Without this a retried
 * message replays a stale state — the classic "agent finished but the pane
 * still says working" ghost, caused by a re-delivered older frame landing
 * after the newer one.
 *
 * A reporter that omits `seq` opts out (every message is accepted in order).
 */
function acceptSeq(record: AgentStateRecord, seq: number | undefined): boolean {
  if (seq === undefined || seq === null || !Number.isFinite(seq)) return true;
  if (seq <= record.lastSeq) return false;
  record.lastSeq = seq;
  return true;
}

/**
 * Wall-clock ordering gate for hook-sourced reports (issue #151).
 *
 * Every Claude Code hook spawns its OWN short-lived node process, and those
 * processes race: `PostToolUse` fires before `Stop`, but if its process is the
 * slower of the two to reach the pipe, its `runDepth: 1` lands *after* `Stop`
 * cleared the turn — and the pane then claims `working` for the full 15-minute
 * trust window with nothing running. That is the "says Running when it's done"
 * half of the inconsistency, and it is invisible from the outside because both
 * reports are individually correct.
 *
 * The stamp is taken by the hook helper at process start, which is the closest
 * thing to the event time available, so comparing it orders reports by when
 * Claude Code fired them rather than by who won the race to the pipe.
 *
 * Strictly `<`, not `<=`: two hooks landing in the same millisecond are
 * genuinely unordered, and arrival order is the best available tiebreak.
 */
function acceptHookAt(record: AgentStateRecord, hookAt: number | undefined): boolean {
  if (hookAt === undefined || hookAt === null || !Number.isFinite(hookAt)) return true;
  if (hookAt < record.lastHookAt) return false;
  record.lastHookAt = hookAt;
  return true;
}

/**
 * Resolve the two stored facts into the state the sidebar renders.
 *
 * `now` is passed in rather than read from the clock so this stays a pure
 * function of the record — which is what makes the expiry rules testable.
 */
export function resolveState(record: AgentStateRecord, now: number): AgentRunState {
  // A pane parked on a human keeps saying so until the agent itself moves on.
  // This signal is the entire point of the feature: it must never time out,
  // because an agent waiting for you emits nothing while it waits, and a
  // decaying `blocked` would silently become `idle` — the exact bug this
  // module exists to remove.
  if (record.awaitingHuman) return 'blocked';

  // A `working` claim is a promise to report again. If a process is killed
  // mid-run it never sends its release, so an un-bounded `working` would be a
  // permanent lie. Past the trust window we admit we do not know rather than
  // keep asserting a run that may be long dead.
  if (record.runDepth > 0) {
    return now - record.updatedAt > WORKING_TRUST_MS ? 'unknown' : 'working';
  }

  return record.sessionOnly ? 'unknown' : 'idle';
}

/** Metadata is dropped once stale so a crashed process can't keep lying. */
export function liveMetadata(record: AgentStateRecord, now: number): AgentMetadata {
  const { expiresAt } = record.metadata;
  if (expiresAt !== undefined && now >= expiresAt) return {};
  return record.metadata;
}

export interface ReportAgentParams {
  seq?: number;
  /** Event wall-clock for hook-sourced reports — orders racing hook processes. */
  hookAt?: number;
  /** True when the agent is parked on a human; false when it resumes. */
  awaitingHuman?: boolean;
  /** Why it is parked ("permission: Bash", "question", …). */
  reason?: string | null;
  /** Refcount delta for nested runs: +1 on run start, -1 on run end. */
  runDelta?: number;
  /** Absolute refcount, for reporters that track it themselves. */
  runDepth?: number;
  /**
   * The answers wmux may offer for this block (issue #128). Omitted leaves any
   * previously declared set alone; an empty array clears it.
   */
  choices?: AgentChoice[];
  /**
   * Internal, set by agent-hook-bridge.ts only and never read off the pipe:
   * this report was inferred from a Claude Code hook, not declared by the agent.
   */
  fromHook?: boolean;
  /**
   * Internal, hook bridge only (#399): the agent has demonstrably moved past
   * the prompt it was showing, so retract the block IF a hook raised it. A no-op
   * for a block the agent declared itself.
   */
  clearHookBlock?: boolean;
}

/**
 * Keep only the choices wmux can actually deliver.
 *
 * A choice with no `key` and no `text` cannot be relayed, and rendering it as a
 * button would produce the worst outcome available: the user clicks "Allow",
 * nothing reaches the agent, and the pane sits blocked while they believe they
 * have answered it. Dropping it is the honest failure — and the count comes
 * back in the RPC result, so a misbehaving reporter learns immediately rather
 * than discovering it through a confused human.
 */
export function sanitizeChoices(raw: unknown): AgentChoice[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AgentChoice[] = [];
  for (const item of raw) {
    const choice = toChoice(item);
    // An id is what an answer names, so a duplicate would make the answer
    // ambiguous — first one wins rather than silently shadowing.
    if (!choice || seen.has(choice.id)) continue;
    seen.add(choice.id);
    out.push(choice);
    if (out.length >= MAX_CHOICES) break;
  }
  return out;
}

/** One raw entry → a deliverable choice, or null if wmux could not act on it. */
function toChoice(item: unknown): AgentChoice | null {
  if (!item || typeof item !== 'object') return null;
  const c = item as Record<string, unknown>;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

  const id = str(c.id)?.trim();
  const label = str(c.label)?.trim();
  if (!id || !label) return null;

  const key = str(c.key);
  const text = str(c.text);
  if (key === undefined && text === undefined) return null;

  return {
    id,
    label,
    ...(key ? { key } : {}),
    ...(text ? { text } : {}),
    ...(c.isDefault ? { isDefault: true } : {}),
  };
}

/** A prompt with more buttons than this is a menu, not a question wmux can usefully mirror. */
const MAX_CHOICES = 12;

/**
 * Apply the blocked half of a report.
 *
 * The one rule worth stating: ANY transition of `awaitingHuman` invalidates the
 * declared answers. Unblocking ends the prompt they belonged to; a fresh block
 * starts a different one. Carrying them across either edge would arm
 * "Allow / Deny" from the previous question against the current one, so a click
 * would send a keystroke the agent never declared for the prompt it is actually
 * showing — or worse, inject into a shell that is not asking anything at all.
 * A report that declares choices for the NEW prompt re-populates them in the
 * same call, via applyChoices below.
 */
function applyBlocked(record: AgentStateRecord, params: ReportAgentParams): void {
  const prevReason = record.blockedReason;
  if (params.awaitingHuman === undefined) {
    if (params.reason !== undefined) record.blockedReason = params.reason;
    if (record.awaitingHuman && record.blockedReason !== prevReason) bumpPrompt(record);
    return;
  }

  const wasAwaiting = record.awaitingHuman;
  record.awaitingHuman = !!params.awaitingHuman;
  // Leaving the blocked state clears the reason with it, so a stale "waiting
  // for permission: Bash" can't outlive the prompt it described.
  record.blockedReason = record.awaitingHuman ? (params.reason ?? null) : null;

  record.blockSource = nextBlockSource(record, wasAwaiting, params);

  if (wasAwaiting !== record.awaitingHuman) {
    record.choices = [];
    record.choicesSig = '';
    record.answeredAt = null;
    // Stamped on the EDGE, not on every blocked report, so re-declaring the
    // same question (a reworded reason, a fresh set of choices) does not
    // restart the clock the sidebar orders its queue by.
    record.blockedSince = record.awaitingHuman ? Date.now() : null;
    if (record.awaitingHuman) bumpPrompt(record);
  } else if (record.awaitingHuman && record.blockedReason !== prevReason) {
    bumpPrompt(record);
  }
}

/**
 * Who owns the block after a report that set `awaitingHuman`. A declared block
 * outranks a hook's inference of the same block, so a hook report never
 * downgrades one (see `blockSource`).
 */
function nextBlockSource(
  record: AgentStateRecord,
  wasAwaiting: boolean,
  params: ReportAgentParams,
): AgentStateRecord['blockSource'] {
  if (!record.awaitingHuman) return null;
  if (wasAwaiting && params.fromHook) return record.blockSource;
  return params.fromHook ? 'hook' : 'declared';
}

/** Apply the declared answers. Omitted leaves them alone; an empty array clears them. */
function applyChoices(record: AgentStateRecord, params: ReportAgentParams): void {
  if (params.choices === undefined) return;
  record.choices = record.awaitingHuman ? sanitizeChoices(params.choices) : [];
  // Compared against what was DECLARED, not against `choices`: answering
  // consumes those, and a retry re-declaring the same answers is the same
  // question, not a new one.
  const sig = JSON.stringify(record.choices);
  if (record.awaitingHuman && record.choices.length > 0 && sig !== record.choicesSig) {
    record.choicesSig = sig;
    bumpPrompt(record);
  }
  // Re-declaring the answers means this is a live question again, so the
  // buttons come back — which is also how a user retries an answer the agent
  // evidently did not act on.
  if (record.choices.length > 0) record.answeredAt = null;
}

/** Apply the run refcount, absolute value winning over a delta. */
function applyRunDepth(record: AgentStateRecord, params: ReportAgentParams): void {
  if (params.runDepth !== undefined && Number.isFinite(params.runDepth)) {
    record.runDepth = Math.max(0, Math.trunc(params.runDepth));
  } else if (params.runDelta !== undefined && Number.isFinite(params.runDelta)) {
    // Clamped at zero: an unbalanced -1 (a subagent whose start we missed)
    // must not drive the count negative and mask a genuine outer run.
    record.runDepth = Math.max(0, record.runDepth + Math.trunc(params.runDelta));
  }
}

/**
 * `pane.report_agent` — the whole point of the protocol.
 * Returns the record when the report was accepted, null when deduped.
 */
export function reportAgent(surfaceId: SurfaceId, params: ReportAgentParams): AgentStateRecord | null {
  const record = getOrCreate(surfaceId);
  if (!acceptSeq(record, params.seq)) return null;
  if (!acceptHookAt(record, params.hookAt)) return null;

  const effective = resolveHookBlock(record, params);
  // Order matters: applyBlocked may clear the answers of a prompt that has just
  // ended, and applyChoices then installs the ones declared for the new prompt.
  record.sessionOnly = false;
  applyBlocked(record, effective);
  applyChoices(record, effective);
  applyRunDepth(record, effective);

  return commit(record);
}

/**
 * The blocked half of a hook-sourced report, adjusted for what wmux knows that
 * the hook did not (#399).
 *
 * - `clearHookBlock` becomes a real unblock, but only for a block a hook raised.
 *   The agent declaring a question itself is a claim no tool event retracts.
 *
 * - A hook block FIRED before the human's last answering keystroke is dropped.
 *   Each hook is its own node process, stamped at start, and on Windows it can
 *   take a second or more to reach the pipe. A user who answers the permission
 *   prompt inside that window types while the pane is not yet blocked, so
 *   noteHumanInput has nothing to clear — and the block then lands after the
 *   answer and stays until the turn ends. The keystroke came after Claude Code
 *   showed the prompt (the stamp is taken after it), so it answered it.
 */
function resolveHookBlock(record: AgentStateRecord, params: ReportAgentParams): ReportAgentParams {
  if (params.clearHookBlock && params.awaitingHuman === undefined
    && record.awaitingHuman && record.blockSource === 'hook') {
    return { ...params, awaitingHuman: false };
  }
  if (params.fromHook && params.awaitingHuman === true && params.hookAt !== undefined
    && Number.isFinite(params.hookAt) && record.lastAnswerInputAt > params.hookAt) {
    return { ...params, awaitingHuman: undefined, reason: undefined };
  }
  return params;
}

/** Who a session handle belongs to — it decides the validator and the restore command. */
export type AgentSessionProvider = 'claude' | 'codex' | 'opencode' | 'agy' | 'qwen' | 'omp' | 'pi';
const SESSION_VALIDATORS: Record<AgentSessionProvider, (id: unknown) => id is string> = {
  claude: isValidClaudeSessionId,
  codex: isValidCodexSessionId,
  opencode: isValidOpencodeSessionId,
  agy: isValidAgyConversationId,
  qwen: isValidQwenSessionId,
  omp: isValidOmpSessionId,
  // A path, checked against pi's sessions dir — the dir default is read per call.
  pi: (id: unknown): id is string => isValidPiSessionFile(id),
};
/** Where a session's transcript lives, when that is not Windows (#428). */
export type AgentSessionHost = 'wsl';

function isSessionProvider(value: unknown): value is AgentSessionProvider {
  return typeof value === 'string' && Object.hasOwn(SESSION_VALIDATORS, value);
}

/** `pane.report_agent_session` — tie the pane to a resumable session handle. */
export function reportAgentSession(
  surfaceId: SurfaceId,
  params: { seq?: number; sessionId: string | null; provider?: unknown; host?: unknown; configDir?: unknown },
): AgentStateRecord | null {
  // Validated at the door, not at the point of use (issue #186). This value
  // arrives over the named pipe — a public interface — and since #186 it can
  // end up on a restored pane's command line. Anything that is not a bare
  // session handle is stored as null rather than kept for a later caller to
  // sanitise, so there is exactly one place this can be got wrong.
  const requested = params.provider ?? 'claude';
  if (!isSessionProvider(requested)) return null;
  const provider: AgentSessionProvider = requested;
  const sessionId = SESSION_VALIDATORS[provider](params.sessionId) ? params.sessionId : null;
  // Claude's handle comes with its hooks, which declare state too — and so does
  // Qwen's, through the same hooks. Codex's and OpenCode's arrive on their own,
  // and say nothing about whether it is working.
  const sessionOnly = provider !== 'claude' && provider !== 'qwen' && !records.has(surfaceId);
  const record = getOrCreate(surfaceId);
  if (!acceptSeq(record, params.seq)) return null;
  if (sessionOnly) record.sessionOnly = true;
  // Anything but the one known value means Windows, as every report before #428 did.
  const host: AgentSessionHost | undefined = params.host === 'wsl' ? 'wsl' : undefined;
  // A WSL Claude's config dir is a path inside the distro.
  const configDir = sessionId && provider === 'claude' && host !== 'wsl' ? normalizeClaudeConfigDir(params.configDir) : undefined;
  const changed = record.sessionId !== sessionId || record.sessionProvider !== provider || record.sessionHost !== host
    || record.sessionConfigDir !== configDir;
  record.sessionId = sessionId;
  record.sessionProvider = provider;
  record.sessionHost = host;
  record.sessionConfigDir = configDir;
  releasedSessions.delete(surfaceId);
  orphanedSessions.delete(surfaceId);
  missingSessions.delete(surfaceId);
  const result = commit(record);
  if (changed) notifySessionChanged();
  return result;
}

/**
 * Saved handles the agent itself said it cannot open, per surface. Codex
 * answers a resume of a thread that never had a turn with "no rollout found";
 * kept, that id fails on every restart, and nothing else ever releases it —
 * the pane never reported it, so there is no record to release. Matched
 * against the id in the persisted tree at save time (agent-session-persistence),
 * so only that exact handle goes.
 */
const missingSessions = new Map<SurfaceId, { provider: AgentSessionProvider; sessionId: string }>();

/** `pane.codex_session_missing` — the saved handle names nothing to resume. */
export function noteMissingSession(surfaceId: SurfaceId, provider: AgentSessionProvider, sessionId: unknown): boolean {
  if (!SESSION_VALIDATORS[provider](sessionId)) return false;
  if (missingSessions.size >= MAX_TRACKED_SURFACES && !missingSessions.has(surfaceId)) {
    missingSessions.delete(missingSessions.keys().next().value!);
  }
  missingSessions.set(surfaceId, { provider, sessionId });
  notifySessionChanged();
  return true;
}

export function isSessionMissing(surfaceId: SurfaceId, provider: AgentSessionProvider, sessionId: string): boolean {
  const missing = missingSessions.get(surfaceId);
  return missing?.provider === provider && missing.sessionId === sessionId;
}

/** `pane.report_metadata` — model / context% / tokens, with a TTL. */
export function reportMetadata(
  surfaceId: SurfaceId,
  params: { seq?: number; model?: string; contextPct?: number; tokens?: string; ttlMs?: number },
): AgentStateRecord | null {
  const record = getOrCreate(surfaceId);
  if (!acceptSeq(record, params.seq)) return null;

  const ttl = Number.isFinite(params.ttlMs) ? Math.max(0, Number(params.ttlMs)) : DEFAULT_METADATA_TTL_MS;
  record.metadata = {
    ...record.metadata,
    ...(params.model !== undefined ? { model: params.model } : {}),
    ...(params.contextPct !== undefined ? { contextPct: params.contextPct } : {}),
    ...(params.tokens !== undefined ? { tokens: params.tokens } : {}),
    expiresAt: Date.now() + ttl,
  };
  return commit(record);
}

/**
 * Which choice an answer means.
 *
 * A named id is looked up directly. An UNNAMED answer resolves only when there
 * is no ambiguity: the agent declared a default, or there is exactly one thing
 * to say. Anything else returns undefined so the caller refuses — guessing
 * between "Allow" and "Deny" on the user's behalf is not a convenience.
 */
function pickChoice(choices: AgentChoice[], wanted: string | undefined): AgentChoice | undefined {
  if (wanted) return choices.find(c => c.id === wanted);
  const declaredDefault = choices.find(c => c.isDefault);
  if (declaredDefault) return declaredDefault;
  return choices.length === 1 ? choices[0] : undefined;
}

/**
 * The Remote Console's answer (#254): a WIRE id, which is the declared id when
 * that fits the wire and an opaque `c<index>` when it does not
 * (`wireChoiceIds`). Resolved against the current prompt's choices only — the
 * caller has already been refused as `stale` if the prompt moved on — and it
 * never falls back to the default the way an unnamed pipe answer does.
 */
function pickWireChoice(choices: AgentChoice[], wireId: string): AgentChoice | undefined {
  const real = resolveWireChoiceId(choices.map(c => c.id), wireId);
  return real === null ? undefined : choices.find(c => c.id === real);
}

export type AnswerFailure =
  | 'unknown-surface'   // nothing has ever reported for this pane
  | 'not-blocked'       // the pane is not asking anything right now
  | 'no-choices'        // blocked, but the agent declared no answers
  | 'unknown-choice'    // the named choice is not on offer
  | 'stale';            // the caller named a prompt the pane is no longer asking

export type AnswerResult =
  | { ok: true; choice: AgentChoice | null; key?: string; text?: string }
  | { ok: false; reason: AnswerFailure };

/**
 * `pane.answer_agent` — the back-channel, and the first method here that is not
 * a `report_*` (issue #128).
 *
 * herdr's protocol is strictly one-way: the multiplexer observes and cannot
 * talk back. This is the other direction — answer the pane that needs you
 * without leaving the pane you are in. It resolves a declared choice into the
 * bytes the agent asked for; the CALLER performs the PTY write, which keeps
 * this module free of any terminal coupling and leaves the resolution testable
 * on its own.
 *
 * Three rules, each of which exists to stop this from becoming a keystroke
 * injection primitive:
 *
 * 1. **Only a pane that is actually asking can be answered.** A pane the agent
 *    has moved on from may well have a human typing in it, and a stale click on
 *    a button the UI has not repainted yet must not push characters into their
 *    shell. `not-blocked` is a refusal, not a no-op.
 *
 * 2. **Only the agent's own declared payloads are sent** for a choice. wmux
 *    never invents a keystroke for someone else's prompt. (Free-form text is a
 *    separate, explicit call — it is `surface.send_text`, which has always
 *    existed and grants nothing new.)
 *
 * 3. **Answering does NOT clear `blocked`.** This is the important one. The
 *    agent must confirm by reporting, exactly as it would if a human had typed
 *    the answer into the pane. Clearing optimistically would mean a mis-declared
 *    key silently stops the pane asking for help while the agent is still stuck
 *    — reintroducing the precise ghost this module exists to remove, in the
 *    dangerous direction. A pane that keeps saying "needs you" after a failed
 *    answer is annoying; one that goes quiet is a bug you find hours later.
 *
 * The choices are consumed on success so a button cannot be answered twice.
 * When the agent re-declares them, they come back.
 */
export function answerAgent(
  surfaceId: SurfaceId,
  params: { choiceId?: string | null; promptId?: number; wireChoiceId?: string },
): AnswerResult {
  const record = records.get(surfaceId);
  if (!record) return { ok: false, reason: 'unknown-surface' };
  if (!record.awaitingHuman) return { ok: false, reason: 'not-blocked' };
  // A caller that names the prompt it answered (the Remote Console does) is
  // refused when the pane has moved on to another question with the same ids.
  if (params.promptId !== undefined && params.promptId !== record.promptId) return { ok: false, reason: 'stale' };
  if (record.choices.length === 0) return { ok: false, reason: 'no-choices' };

  const choice = params.wireChoiceId === undefined
    ? pickChoice(record.choices, params.choiceId?.trim())
    : pickWireChoice(record.choices, params.wireChoiceId);
  // An unnamed answer against a multi-way prompt with no declared default is
  // ambiguous, and picking one for the user would be worse than refusing.
  if (!choice) return { ok: false, reason: 'unknown-choice' };

  record.choices = [];
  record.answeredAt = Date.now();
  commit(record);

  return { ok: true, choice, ...(choice.key ? { key: choice.key } : {}), ...(choice.text ? { text: choice.text } : {}) };
}

/**
 * Does this chunk of PTY input constitute *answering* something? (issue #151)
 *
 * Arrow keys, page-up and the mouse are how a human READS a pane they were sent
 * to; they must not be mistaken for a reply. Anything that commits — a printable
 * character, Enter, or a bare Escape — is one. So: strip the CSI (`ESC [ … `)
 * and SS3 (`ESC O x`) sequences the navigation keys are made of, and judge what
 * is left.
 *
 * Exported for the tests, because the difference between "scrolled up to look"
 * and "typed 2 and hit Enter" is the entire correctness of noteHumanInput.
 */
export function isAnsweringInput(data: string): boolean {
  const ESC = 0x1b;
  let i = 0;
  while (i < data.length) {
    const code = data.charCodeAt(i);

    if (code === ESC) {
      const skipped = skipEscapeSequence(data, i);
      // A bare Escape is not navigation — it dismisses, denies, or cancels.
      if (skipped === i) return true;
      i = skipped;
      continue;
    }

    // Enter/newline submits; Backspace, Delete and Tab are edits of an answer in
    // progress. All are deliberate acts on whatever the pane is showing.
    if (code === 0x0d || code === 0x0a || code === 0x08 || code === 0x7f || code === 0x09) return true;
    // Anything printable, including non-ASCII: the human is typing a reply.
    if (code > 0x1f && code !== 0x7f) return true;
    i++;
  }
  return false;
}

/**
 * Index just past the escape sequence starting at `i`, or `i` itself when this
 * ESC does not begin one (a bare Escape keypress).
 *
 * Only the two shapes the navigation keys and the mouse actually arrive in:
 * CSI (`ESC [` params, intermediates, final byte `@`–`~`) and SS3 (`ESC O x`).
 */
function skipEscapeSequence(data: string, i: number): number {
  const next = data[i + 1];
  if (next === 'O') return i + 3 <= data.length ? i + 3 : data.length;
  if (next !== '[') return i;

  let j = i + 2;
  while (j < data.length) {
    const code = data.charCodeAt(j);
    // Parameter and intermediate bytes run 0x30–0x3f and 0x20–0x2f; the first
    // byte outside those ends the sequence.
    if (code > 0x3f) return j + 1;
    j++;
  }
  return data.length;
}

/**
 * The human typed into this pane (issue #151).
 *
 * The one case Claude Code's hooks cannot cover: a permission prompt fires
 * `Notification`, the user approves it, and the approved tool then runs for
 * three minutes — during which NO hook fires, because `PreToolUse` already ran
 * before the prompt and `PostToolUse` only fires at the end. The pane keeps
 * saying "Needs you" long after the user answered it, which is the complaint in
 * issue #151 and the fastest way to teach someone the status is not worth
 * reading.
 *
 * This is deliberately NOT a relaxation of answerAgent's rule 3. That rule says
 * *wmux* may not declare a prompt answered on its own say-so, because wmux
 * guessing at another program's UI fails silently. This is the opposite
 * situation: the fact is wmux's own — it owns the PTY, so it knows with
 * certainty that a human pressed Enter in that pane, which is what answering a
 * terminal prompt IS. Nothing is being inferred about Claude Code's interface.
 *
 * The failure mode is bounded and self-healing in the safe direction: if the
 * keystroke did not actually satisfy the agent, the very next thing the agent
 * does — a tool, a turn end, or the 60-second idle nudge — reports the truth and
 * the pane goes back to asking. A block that clears a few seconds early is a
 * cosmetic miss; a block that never clears makes the whole sidebar untrustworthy.
 * (The nudge only re-asserts a block INSIDE a live turn; agent-hook-bridge.ts
 * stops it inventing one on a pane that has already finished. That is the case
 * this self-heal needs, and the one it does not.)
 *
 * The second thing a keystroke can settle is an INTERRUPT, and that one has no
 * hook at all: pressing Escape mid-run stops the turn and Claude Code says
 * nothing about it — measured directly, `updatedAt` is byte-identical before and
 * after, so it is not a stale report but no report. The pane therefore keeps
 * asserting `working` for a turn the user cancelled, until the next prompt or
 * the 15-minute trust window. Handled here rather than by reading the TUI for an
 * "Interrupted" line, because a keystroke wmux owns cannot break the day Claude
 * Code rewords its output — the failure this module exists to avoid.
 *
 * The Escape test is exact-match rather than isAnsweringInput's "contains a bare
 * ESC": Alt+key also arrives as ESC followed by a character, and reading that as
 * an interrupt would retract a run nobody stopped. A real Escape keypress is one
 * byte on its own.
 *
 * Like the block clear, it only ever CLEARS, and only for a pane that has
 * declared something — a plain shell, where Escape means whatever the shell says
 * it means, has no record and is left entirely alone. The worst a wrong guess
 * does is under-report for one event, and the next hook corrects it.
 *
 * Returns true when something was actually retracted, so the caller can tell
 * whether anything happened.
 */
export function noteHumanInput(surfaceId: SurfaceId, data: string): boolean {
  const record = records.get(surfaceId);
  if (!record) return false;

  const answering = isAnsweringInput(data);
  // Stamped whether or not the pane is blocked yet: a hook block can still be
  // on its way to the pipe (#399, see resolveHookBlock).
  if (answering) record.lastAnswerInputAt = Date.now();

  // Escape, alone, against a live run: the turn was cancelled. Clears the block
  // too — escaping a permission prompt dismisses the question with it.
  if (data === '\x1b' && record.runDepth > 0) {
    record.runDepth = 0;
    record.awaitingHuman = false;
    record.blockSource = null;
    record.blockedReason = null;
    record.blockedSince = null;
    record.choices = [];
    record.answeredAt = null;
    commit(record);
    return true;
  }

  if (!record.awaitingHuman) return false;
  if (!answering) return false;

  record.awaitingHuman = false;
  record.blockSource = null;
  record.blockedReason = null;
  record.blockedSince = null;
  record.choices = [];
  record.answeredAt = null;
  commit(record);
  return true;
}

/**
 * `pane.release_agent` — the agent is deliberately letting go of the pane.
 * The record is removed entirely so the pane reads `unknown` rather than
 * lingering as a ghost `working`.
 */
export function releaseAgent(surfaceId: SurfaceId, params: { seq?: number } = {}): boolean {
  const record = records.get(surfaceId);
  if (!record) return false;
  if (!acceptSeq(record, params.seq)) return false;
  forget(surfaceId);
  return true;
}

/**
 * The pane's shell is back at its prompt: an agy that was running there has
 * exited, and with it the conversation the user chose to leave.
 *
 * agy has no session-end hook, so this is how wmux learns of the exit — the
 * same signal that ends the pane's agent identity. Only an agy handle is
 * released: any other provider's is that agent's own business, and arrives
 * with its own release. `ranAgy` covers the agy that exited before it ever
 * reported (a resumed conversation reports at its first message): there is no
 * record to drop then, but the id restored into the tab must still not be
 * reopened next time. It is known only where the shell reports the commands
 * it runs (bash, WSL); the PowerShell integration reports ssh alone, so there
 * such an agy keeps its id — the safe direction, a conversation reopened.
 *
 * The caller refuses this while wmux quits, as for every other release.
 */
export function releaseAgyAtPrompt(surfaceId: SurfaceId, ranAgy: boolean): boolean {
  const record = records.get(surfaceId);
  if (record?.sessionId && record.sessionProvider !== 'agy') return false;
  if (!record?.sessionId && !ranAgy) return false;
  // forget() announces a dropped session itself; with none, the restored id in
  // session.json is what changes, so say so for a prompt save.
  if (record) forget(surfaceId);
  else {
    releasedSessions.add(surfaceId);
    orphanedSessions.delete(surfaceId);
  }
  if (!record?.sessionId) notifySessionChanged();
  return true;
}

/**
 * A pi quit (#382) on a pane wmux holds no record for: the handle that matters
 * is the one restored into the tab from session.json, which the extension
 * names but which was never re-reported (pi reports a file only once it is on
 * disk). Marking the surface released makes the next save drop it, exactly as
 * `forget()` would have; the caller has already refused this while wmux quits.
 */
export function releasePiWithoutRecord(surfaceId: SurfaceId): boolean {
  if (records.has(surfaceId)) return false;
  releasedSessions.add(surfaceId);
  orphanedSessions.delete(surfaceId);
  notifySessionChanged();
  return true;
}

/**
 * The PTY exited — whatever the process declared is now a lie.
 *
 * This MUST announce, not just delete: the renderer holds its own copy of the
 * last broadcast state, so a silent delete leaves the sidebar rendering a dead
 * pane as `working` or `blocked` forever. A shell can exit while its tab stays
 * open, so the surface is still on screen to render. Announcing a ghost is the
 * precise failure this whole module exists to prevent.
 *
 * It must NOT release the session handle. The process is gone, but nothing says
 * the user left the conversation (see `orphanedSessions`). Releasing here is what
 * turned a Store update of PowerShell into every Claude and Codex tab coming
 * back as a bare shell.
 */
export function clearAgentState(surfaceId: SurfaceId): void {
  const record = records.get(surfaceId);
  if (!record) return;
  if (record.sessionId) {
    if (orphanedSessions.size >= MAX_TRACKED_SURFACES && !orphanedSessions.has(surfaceId)) {
      orphanedSessions.delete(orphanedSessions.keys().next().value!);
    }
    orphanedSessions.set(surfaceId, {
      provider: record.sessionProvider ?? 'claude',
      sessionId: record.sessionId,
      ...(record.sessionHost ? { host: record.sessionHost } : {}),
      ...(record.sessionConfigDir ? { configDir: record.sessionConfigDir } : {}),
    });
  }
  forget(surfaceId, { release: false });
}

/**
 * Drop a surface's record and tell the renderer it is now `unknown`.
 *
 * `unknown` is sent explicitly rather than by snapshotting a blank record: a
 * blank record resolves to `idle`, and `idle` is a CLAIM — the sidebar gives a
 * declared state precedence over its own inference. A forgotten pane has made
 * no claim at all, so it must fall back to the heuristic, not be pinned idle.
 *
 * `release: false` is the PTY-exit path: the record goes, the handle does not.
 */
function forget(surfaceId: SurfaceId, { release = true }: { release?: boolean } = {}): void {
  const dropsSession = release && (!!records.get(surfaceId)?.sessionId || orphanedSessions.has(surfaceId));
  if (release) {
    releasedSessions.add(surfaceId);
    orphanedSessions.delete(surfaceId);
  }
  records.delete(surfaceId);
  if (dropsSession) notifySessionChanged();
  send({
    surfaceId,
    state: 'unknown',
    blockedReason: null,
    blockedSince: null,
    choices: [],
    answeredAt: null,
    sessionId: null,
    runDepth: 0,
    metadata: {},
    updatedAt: Date.now(),
  });
}

export interface AgentStateSnapshot {
  surfaceId: SurfaceId;
  state: AgentRunState;
  blockedReason: string | null;
  /** Answers the sidebar may offer for this pane — empty unless the agent declared them. */
  choices: AgentChoice[];
  /** When an answer was last relayed, so the UI can say "sent" instead of re-offering. */
  answeredAt: number | null;
  sessionId: string | null;
  sessionProvider?: AgentSessionProvider;
  sessionConfigDir?: string;
  runDepth: number;
  metadata: AgentMetadata;
  updatedAt: number;
  /** When this pane became blocked — how long it has been waiting on you. */
  blockedSince: number | null;
}

function snapshot(record: AgentStateRecord, now = Date.now()): AgentStateSnapshot {
  return {
    surfaceId: record.surfaceId,
    state: resolveState(record, now),
    blockedReason: record.blockedReason,
    // Only ever offered for a pane that is genuinely asking: a snapshot taken
    // mid-transition must not arm a button for a prompt that has closed.
    choices: resolveState(record, now) === 'blocked' ? record.choices : [],
    answeredAt: record.answeredAt,
    sessionId: record.sessionId,
    sessionProvider: record.sessionProvider,
    ...(record.sessionConfigDir ? { sessionConfigDir: record.sessionConfigDir } : {}),
    runDepth: record.runDepth,
    metadata: liveMetadata(record, now),
    updatedAt: record.updatedAt,
    // Only meaningful while blocked. Reported as null otherwise so a consumer
    // cannot accidentally render "waiting 4m" for a pane that resumed.
    blockedSince: resolveState(record, now) === 'blocked' ? record.blockedSince : null,
  };
}

/**
 * The identity of the question a pane is asking right now, or null when it is
 * not blocked (#254). Kept off `AgentStateSnapshot` on purpose: only the
 * Remote Console needs it, and the snapshot is what every renderer receives.
 */
export function currentPromptId(surfaceId: SurfaceId): number | null {
  const record = records.get(surfaceId);
  if (!record || resolveState(record, Date.now()) !== 'blocked') return null;
  return record.promptId;
}

/**
 * What the question a pane is asking right now SAYS — its reason and its
 * declared answers (id and label, in declared order) — or null when it is not
 * blocked (#254). The Remote Console's roster text comes from the renderer, a
 * hop behind this record, while `currentPromptId` is read here at send time;
 * the roster attaches the prompt id only while the renderer's copy still says
 * exactly this, so a card can never show one question under the next one's id.
 */
export function currentPromptView(surfaceId: SurfaceId): { reason: string | null; choices: { id: string; label: string }[] } | null {
  const record = records.get(surfaceId);
  if (!record || resolveState(record, Date.now()) !== 'blocked') return null;
  return { reason: record.blockedReason, choices: record.choices.map(c => ({ id: c.id, label: c.label })) };
}

/**
 * Who raised the pane's current block, or null when it is not blocked (#399).
 * Kept off the snapshot like `currentPromptId`: only the hook bridge needs it.
 */
export function getBlockSource(surfaceId: SurfaceId): 'hook' | 'declared' | null {
  const record = records.get(surfaceId);
  return record?.awaitingHuman ? record.blockSource : null;
}

export function getAgentState(surfaceId: SurfaceId): AgentStateSnapshot | undefined {
  const record = records.get(surfaceId);
  return record ? snapshot(record) : undefined;
}

export function listAgentStates(): AgentStateSnapshot[] {
  const now = Date.now();
  return [...records.values()].map(r => snapshot(r, now));
}

/** Panes currently parked on a human — what "which one needs me?" resolves to. */
export function listBlocked(): AgentStateSnapshot[] {
  return listAgentStates().filter(s => s.state === 'blocked');
}

function commit(record: AgentStateRecord): AgentStateRecord {
  record.updatedAt = Date.now();
  record.state = resolveState(record, record.updatedAt);
  broadcast(record);
  return record;
}

function broadcast(record: AgentStateRecord): void {
  send(snapshot(record));
}

function send(payload: AgentStateSnapshot): void {
  BrowserWindow.getAllWindows().forEach(win => {
    if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.AGENT_STATE, payload);
  });
  notifyBroadcastListeners();
}

/**
 * Main-side listeners told "a declared state changed" (#254).
 *
 * The Remote Console's roster pump is the consumer: it re-reads the roster from
 * the renderer when this fires rather than polling at a rate that would have to
 * be fast enough to feel live. The listener gets NO payload on purpose — the
 * roster is the renderer's merged view (#235, #253), not this record, and a
 * payload here would invite a second, disagreeing roster built in main.
 *
 * Every call is isolated: this runs inside every report_* on the pipe path, and
 * a listener that throws must never turn an agent's report into an RPC error.
 */
const broadcastListeners = new Set<() => void>();

export function onAgentStateBroadcast(listener: () => void): () => void {
  broadcastListeners.add(listener);
  return () => { broadcastListeners.delete(listener); };
}

function notifyBroadcastListeners(): void {
  for (const listener of broadcastListeners) {
    try {
      listener();
    } catch {
      // A console bug is not the reporting agent's problem.
    }
  }
}

/** Test seam — drops all tracked state. */
export function resetAgentState(): void {
  records.clear();
  releasedSessions.clear();
  orphanedSessions.clear();
  missingSessions.clear();
}
