# wmux-plugin-version: 3
"""wmux status reporting for Hermes Agent.

Auto-installed by wmux to <HERMES_HOME>/plugins/wmux/ (and each profile's
plugins/wmux/) by hermes-context.ts under the Status hooks consent, and enabled
with `hermes plugins enable wmux`.

-- What it does ---------------------------------------------------------------

Hermes has no Claude-style settings.json hooks, but its plugin hooks cover the
same lifecycle. Each one is translated into the Claude Code hook event wmux
already understands and handed to wmux's own hook helper (wmux-hook.js, next to
$WMUX_CLI), so notifications, "Needs you", the sidebar's working/idle state, the
prompt log and the diff refresh all take the path Claude Code's hooks take:

  subagent_start           -> (records the child's parent; sends nothing)
  on_session_start         -> SessionStart
  pre_llm_call             -> UserPromptSubmit  (a turn started; the human replied)
  pre_tool_call            -> PreToolUse
  post_tool_call           -> PostToolUse
  on_human_input_request   -> Notification      (approval, clarify, sudo, elicitation)
  on_session_end (a turn)  -> Stop              (completed, failed or interrupted)
  on_session_finalize      -> SessionEnd        (Hermes is exiting this session)

A block is retracted the way Claude Code's is (#399): the prompting tool call's
PostToolUse, matched by its `tool_use_id`, or the turn's Stop.

-- Which pane -------------------------------------------------------------------

Hermes runs every session in ONE shared gateway process, whatever terminal the
`hermes` client was typed into. The gateway's os.environ belongs to whichever
pane happened to start it, so WMUX_SURFACE_ID there names the wrong pane (or a
pane that no longer exists) for every other session.

The right pane is the CLIENT's. A shell-launched client sends its allowlisted
environment with the session (`agent.session_client_env`), and wmux adds the
WMUX_* routing names to `terminal.client_env_passthrough` so they travel. Each
hook reads that session's bound client env; a session id seen with it is
remembered, so a hook fired where the env is not bound (a worker thread) still
lands in the right pane, and a delegated child reports into its parent's pane.

A session with no client env (the desktop app, a messaging gateway) belongs to
no pane and reports nothing. Only a Hermes too old to have per-session client
envs (one process per client) falls back to os.environ.

The pipe token is a credential, so Hermes never lets it travel; it is read from
wmux's token file, which is the same for every pane of one wmux instance.

-- Rules ----------------------------------------------------------------------

- Never forward a session id. wmux files an id with no provider as Claude's,
  and a restore would type `claude --resume <hermes-id>`.
- Subagents (delegate_task) fire the same hooks under their own session id.
  Their tool events carry `agent_id` so they never retract the main thread's
  block, their prompt is not a user prompt, and their turn end is
  SubagentStop, never the parent's Stop.
- Tool events outside a main-thread turn are dropped: Hermes's post-turn
  memory/skill review fork shares the main session id but fires no turn start
  or end, and would leave the pane "working" after the Stop.
- Hook processes for one pane run one at a time, in order, on a worker thread:
  wmux orders reports by the time each helper process started.
- Nothing here may raise into Hermes or block a turn.
"""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading

_MAX_PROMPT = 4000
_MAX_MESSAGE = 300
_TOOL_EVENTS = {"PreToolUse", "PostToolUse"}
# Queued tool events past which further ones are dropped (lifecycle events never are).
_TOOL_BACKLOG = 64
# Bound on each remembered session table.
_MAX_ROUTES = 2048

# The client env names that pick a pane. Kept in step with HERMES_ROUTING_ENV in
# hermes-context.ts, which adds them to `terminal.client_env_passthrough`.
_ROUTING_ENV = ("WMUX", "WMUX_SURFACE_ID", "WMUX_CLI", "WMUX_NODE", "WMUX_NODE_ELECTRON",
                "WMUX_PIPE", "WMUX_INSTANCE")

# Hermes tool name -> the Claude Code name wmux's sidebar and diff view know.
_TOOL_NAMES = {
    "terminal": "Bash",
    "read_file": "Read",
    "write_file": "Write",
    "patch": "Edit",
    "search_files": "Grep",
    "web_search": "WebSearch",
    "web_extract": "WebFetch",
    "skill_view": "Skill",
    "todo_list": "TodoWrite",
}
_EDIT_TOOLS = {"write_file", "patch"}

_NOTIFY = {
    # kind -> (notification_type, message prefix)
    "approval": ("permission_prompt", "Hermes needs your approval"),
    "sudo": ("permission_prompt", "Hermes needs your sudo password"),
    "clarify": ("elicitation_dialog", "Hermes has a question"),
    "elicitation": ("elicitation_dialog", "Hermes needs your input"),
}


# --- Which pane ------------------------------------------------------------------

_NO_CLIENT_ENV = object()


def _bound_client_env():
    """The session's client env, None when the session has none, or _NO_CLIENT_ENV
    when this Hermes predates per-session client envs (one process per client)."""
    try:
        from agent.session_client_env import bound_client_env
    except Exception:
        return _NO_CLIENT_ENV
    try:
        return bound_client_env()
    except Exception:
        return None


def _pane_from(env):
    """The routing values when `env` is a wmux pane's, else None."""
    if not env or env.get("WMUX") != "1" or not env.get("WMUX_SURFACE_ID") or not env.get("WMUX_CLI"):
        return None
    return tuple((name, env.get(name, "")) for name in _ROUTING_ENV)


_lock = threading.Lock()
_routes: dict = {}      # session id -> pane (None: a session known not to be in a pane)
_parents: dict = {}     # child session id -> parent session id
_children: set = set()  # delegated child session ids
_reporters: dict = {}   # surface id -> _Reporter


def _remember(table: dict, key, value) -> None:
    if key not in table and len(table) >= _MAX_ROUTES:
        for old in list(table)[: _MAX_ROUTES // 4]:
            table.pop(old, None)
    table[key] = value


def _session(kwargs: dict) -> str:
    sid = kwargs.get("session_id")
    return sid if isinstance(sid, str) else ""


def _route(sid: str):
    """The pane this hook belongs to, or None."""
    env = _bound_client_env()
    with _lock:
        if env is _NO_CLIENT_ENV:
            return _pane_from(os.environ)
        if env is not None:
            pane = _pane_from(env)
            if sid:
                _remember(_routes, sid, pane)
            return pane
        if sid in _routes:
            return _routes[sid]
        parent = _parents.get(sid)
        return _routes.get(parent) if parent else None


def _reporter_for(pane):
    if pane is None:
        return None
    surface = dict(pane)["WMUX_SURFACE_ID"]
    with _lock:
        rep = _reporters.get(surface)
        if rep is None or rep.pane != pane:
            if rep is not None:
                rep.close()
            rep = _Reporter(pane)
            _reporters[surface] = rep
        return rep


def _is_child(sid: str) -> bool:
    with _lock:
        return bool(sid) and sid in _children


def _read_pipe_token(instance: str) -> str:
    base = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    path = os.path.join(base, "wmux" + (f"-{instance}" if instance else ""), "pipe-token")
    try:
        with open(path, encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return ""


# --- Reporting -------------------------------------------------------------------

class _Reporter:
    """One pane's ordered queue of hook-helper runs."""

    def __init__(self, pane):
        self.pane = pane
        values = dict(pane)
        self.base = None
        script = os.path.join(os.path.dirname(values["WMUX_CLI"]), "wmux-hook.js")
        if os.path.isfile(script):
            self.base = [values.get("WMUX_NODE") or "node", script]
        # The gateway's own WMUX_* values name some other pane: replace them all.
        env = {k: v for k, v in os.environ.items() if not k.startswith("WMUX")}
        env.update({k: v for k, v in values.items() if v})
        token = _read_pipe_token(values.get("WMUX_INSTANCE", "")) or os.environ.get("WMUX_PIPE_TOKEN", "")
        if token:
            env["WMUX_PIPE_TOKEN"] = token
        if values.get("WMUX_NODE_ELECTRON") == "1":
            env["ELECTRON_RUN_AS_NODE"] = "1"
        self.env = env
        # A main-thread turn is running; see the module header.
        self.active = False
        self._queue: "queue.Queue" = queue.Queue()
        self._closed = False
        if self.base:
            threading.Thread(target=self._run, name="wmux-hooks", daemon=True).start()

    def close(self) -> None:
        self._closed = True
        self._queue.put((None, None))

    def send(self, event: str, payload: dict) -> None:
        if not self.base or self._closed:
            return
        if event in _TOOL_EVENTS and self._queue.qsize() >= _TOOL_BACKLOG:
            return  # never drop a Stop, SessionEnd or Notification
        self._queue.put((event, payload))

    def flush(self, timeout: float = 8.0) -> None:
        if not self.base or self._closed:
            return
        done = threading.Event()
        self._queue.put((None, done))
        done.wait(timeout)

    def _run(self) -> None:
        while True:
            event, payload = self._queue.get()
            if event is None:
                if payload is None:
                    return
                payload.set()
                continue
            self._spawn(event, payload)

    def _spawn(self, event: str, payload: dict) -> None:
        flags = 0x08000000 if sys.platform == "win32" else 0  # CREATE_NO_WINDOW
        try:
            proc = subprocess.Popen(
                self.base + ["--event", event],
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=self.env,
                creationflags=flags,
            )
            try:
                proc.communicate(json.dumps(payload).encode("utf-8"), timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        except Exception:
            pass


def _tool_payload(kwargs: dict, child: bool) -> dict:
    name = kwargs.get("tool_name") if isinstance(kwargs.get("tool_name"), str) else ""
    payload = {"tool_name": _TOOL_NAMES.get(name, name)}
    call_id = kwargs.get("tool_call_id")
    if isinstance(call_id, str) and call_id:
        payload["tool_use_id"] = call_id
    args = kwargs.get("args")
    if name in _EDIT_TOOLS and isinstance(args, dict) and isinstance(args.get("path"), str):
        payload["tool_input"] = {"file_path": args["path"]}
    if child:
        payload["agent_id"] = _session(kwargs)[:128]
        payload["agent_type"] = "subagent"
    return payload


# --- Hooks -----------------------------------------------------------------------

def _on_subagent_start(**kwargs):
    # Fires in the parent before the child runs, so the child's own
    # on_session_start (which carries no parent id) is recognised as a child's,
    # and the child reports into its parent's pane.
    child = kwargs.get("child_session_id")
    parent = kwargs.get("parent_session_id")
    if not isinstance(child, str) or not child:
        return
    with _lock:
        _children.add(child)
        if isinstance(parent, str) and parent:
            _remember(_parents, child, parent)


def _on_session_start(**kwargs):
    sid = _session(kwargs)
    if _is_child(sid):
        return
    rep = _reporter_for(_route(sid))
    if rep:
        rep.send("SessionStart", {})


def _on_pre_llm_call(**kwargs):
    sid = _session(kwargs)
    parent = kwargs.get("parent_session_id")
    if parent:
        if sid:
            with _lock:
                _children.add(sid)
                if isinstance(parent, str):
                    _remember(_parents, sid, parent)
        return
    if _is_child(sid):
        return
    rep = _reporter_for(_route(sid))
    if not rep:
        return
    rep.active = True
    payload = {}
    msg = kwargs.get("user_message")
    if isinstance(msg, str) and msg.strip():
        payload["prompt"] = msg[:_MAX_PROMPT]
    rep.send("UserPromptSubmit", payload)


def _tool_event(event: str, kwargs: dict) -> None:
    sid = _session(kwargs)
    rep = _reporter_for(_route(sid))
    if not rep or not rep.active:
        return
    rep.send(event, _tool_payload(kwargs, _is_child(sid)))


def _on_pre_tool_call(**kwargs):
    _tool_event("PreToolUse", kwargs)
    return None


def _on_post_tool_call(**kwargs):
    _tool_event("PostToolUse", kwargs)


def _on_human_input_request(**kwargs):
    rep = _reporter_for(_route(_session(kwargs)))
    if not rep:
        return
    kind = kwargs.get("kind") if isinstance(kwargs.get("kind"), str) else ""
    ntype, text = _NOTIFY.get(kind, ("permission_prompt", "Hermes needs you"))
    prompt = kwargs.get("prompt")  # force-redacted by Hermes
    if isinstance(prompt, str) and prompt.strip():
        text = f"{text}: {' '.join(prompt.split())}"
    rep.send("Notification", {"message": text[:_MAX_MESSAGE], "notification_type": ntype})


def _on_session_end(**kwargs):
    sid = _session(kwargs)
    rep = _reporter_for(_route(sid))
    if not rep:
        return
    if _is_child(sid):
        with _lock:
            _children.discard(sid)
        rep.send("SubagentStop", {"agent_id": sid[:128], "agent_type": "subagent"})
        return
    rep.active = False
    rep.send("Stop", {})


def _on_session_finalize(**kwargs):
    sid = _session(kwargs)
    if _is_child(sid):
        return
    rep = _reporter_for(_route(sid))
    if not rep:
        return
    rep.send("SessionEnd", {})
    rep.flush()  # Hermes may be exiting: deliver before the daemon thread dies


_HOOKS = {
    "subagent_start": _on_subagent_start,
    "on_session_start": _on_session_start,
    "pre_llm_call": _on_pre_llm_call,
    "pre_tool_call": _on_pre_tool_call,
    "post_tool_call": _on_post_tool_call,
    "on_human_input_request": _on_human_input_request,
    "on_session_end": _on_session_end,
    "on_session_finalize": _on_session_finalize,
}


def _guarded(fn):
    def wrapper(**kwargs):
        try:
            fn(**kwargs)
        except Exception:
            pass
        return None
    wrapper.__name__ = fn.__name__
    return wrapper


def register(ctx):
    # Always registered: the gateway that loads this plugin may have been
    # started outside wmux and still serve sessions typed into wmux panes.
    # Every hook is a no-op for a session that is not in a pane.
    for name, fn in _HOOKS.items():
        ctx.register_hook(name, _guarded(fn))
