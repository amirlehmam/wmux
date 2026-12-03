# Remote workspace views: ssh targets and WSL folders

Two kinds of workspace pay a `wsl.exe` start for every call a view makes, and share one layer that
keeps that cost down:

- an **ssh workspace**: its session runs on a remote host and an external script or integration told
  wmux so (`wmux set-ssh-target`, see `DEVCONTAINER.md`). The folder view, code and markdown viewers, Diff tab, Git view and the
  sidebar's branch marker are served from that host;
- a **WSL folder**: the workspace's folder is on a WSL share (`\\wsl.localhost\<distro>\...`), where git
  runs inside the distro.

The route of one call: the caller builds the per-call command (`wsl.exe -d <distro> --exec ssh <options>
<destination> <command>` for a host, `wsl.exe -d <distro> --exec sh -c <script>` for a distro), holds a slot
of the gate (`exec-gate.ts`), and the routed runner (`exec-worker-routed.ts`) hands it to a persistent worker
(`exec-worker.ts`) or, when it cannot, spawns it. Independent git commands of one request are one
script (`exec-git-batch.ts`), and polls are answered from a shared snapshot (`exec-snapshot.ts`).
`exec-location.ts` says which of the two places a call is for (`GitContext`: its lane, its location, its
directory and its word for the trace), so there is one copy of each module.

The cost of an action is the number of sequential spawns it makes times the cost of one start.
`tests/unit/ssh-spawn-counts.test.ts` and `tests/unit/wsl-spawn-counts.test.ts` state that number for each
action: **a change that raises one is a regression.**

## Behaviour contract

- **A click goes first.** Every spawn is `fg` (a person is waiting: the folder view, opening or saving a
  file, a Git view request a click made) or `bg` (a poll nobody waits on). Per host or distro the gate
  allows three spawns at once, a waiting `fg` starts before any waiting `bg`, and a `bg` never takes the last
  free slot. Anything that does not say is `fg`. The renderer marks a request `poll` only for a timer's
  own pass; the first request of a view, a new file, a pane shown again, Refresh and an agent's edit are
  asked as a person asks.
- **A request a person made never reads the poll cache,** and drops the entry it would have used. A click
  that asks for the same view as a poll in flight does not join the poll's run.
- **Snapshot and fingerprint.** A poll first asks for the location's fingerprint, one small spawn shared
  by every consumer for 1.75 s and while it runs. If it equals the one the last answer was computed
  under, that answer is served; otherwise the consumer's own code runs and the result is kept. A file's
  diff is fetched again only when that file's own key changed. A failed fingerprint or answer is never
  stored, and an unreachable host is an error, never "no changes".
- **The fingerprint** is the top level, every ref with its object, and for every worktree `git status
  --porcelain=v2 --branch -z -unormal` plus the size and nanosecond mtime of every modified or untracked
  file. The remote side hashes it and prints digests (per-file keys up to 100 files per worktree, then one
  key for the worktree). It is unusable, and polls run in full, where the
  host has no hash tool, `awk`, `mktemp -d` or `stat -c`, or more than 2000 files in a worktree are
  modified or untracked; an unusable host is not asked again for five minutes.
- **Back-off.** While the fingerprint stays equal and nobody has used the location for 30 s, each further
  unchanged fingerprint doubles how long the next one is held back, up to 30 s, and polls inside the window
  are answered with no spawn. It starts over on a different fingerprint, any `fg` spawn on the location, a
  write through wmux (which also invalidates the snapshot) and an agent hook edit signal. Hidden panes do
  not poll.
- **What the fingerprint cannot see** makes it miss a change, never invent one: a file rewritten with
  the same size and a deliberately restored mtime (`touch -r`, `rsync -t`), a file name with a newline,
  ignored files, and a change inside the 1.75 s after it was taken.

## The persistent worker

`wsl.exe -d <distro> --exec ssh <the call's options> <destination> <bootstrap>` (or `wsl.exe -d <distro>
--exec sh -c <bootstrap>` for a distro) starts one long-lived `sh` loop that serves calls over stdin and
stdout, so a call after the first costs the remote work plus a round trip. **Correctness never depends on
it:** any problem ends in the per-call spawn for that request, and the worker is torn down and not started
again for a while. `WMUX_SSH_WORKER=0` switches it off for both places; it is on only on Windows.

The bootstrap and the loop are constants. The command line holds no user-controlled byte; everything else
is base64 inside a request:

    Q <nonce>           start a request; nonce = 16 random bytes as hex, made per request
    C <base64 line>     the command: the very base64 the per-call route sends
    I <base64 line>     the bytes for the script's stdin (a save's content)
    G <nonce>           go

The loop runs the decoded command in a fresh subshell with `set -f`, its stdin a file and its stdout and
stderr two files, so what a script prints cannot reach the worker's own stdout. The answer:

    <nonce> BEGIN
    O <base64 line>     stdout
    E <base64 line>     stderr
    S <status> <stdout bytes> <stderr bytes>
    <nonce> END

Parsing is strict (`WorkerProcess.onLine`): lines before our `BEGIN` are dropped as noise (an sshd banner),
and afterwards a line out of order, with bad base64, with sizes that do not add up, or after `END` is a
worker failure. Content cannot forge a marker: it is base64 behind an `O ` or `E ` tag.

**Which calls are run again.** A request is *started* once its `G` line began to be written. After a
failure (the worker exited, hung to the timeout, or sent a malformed or truncated answer):

| | Only reads | May write |
| --- | --- | --- |
| never started | run per call | run per call |
| started | run per call | not run again: a timeout is a timeout, anything else is status 255 (`ssh-unreachable`) |

"Only reads" is stated by the caller (`idempotent: true`): listings, file reads, every git command. A save,
create, rename and delete are not, and a call that says nothing is not. For a WSL folder only an
`idempotent` call goes to the worker at all, and a single git call travels as a constant script with the
directory and every environment value as positional arguments.

**Lifecycle.** Started lazily by the first request of a host or distro (after a handshake), or ahead of it
for the workspace on screen (`exec-warm.ts`, at background priority). A failed handshake marks the host
unusable for five minutes; a later failure backs off 30 s, doubling to five minutes. A worker idle for as
long as the shared ssh connection persists (300 s) gets its stdin closed and is killed if it lingers. It
is killed on a timeout or protocol failure, when its workspace's target is cleared or changed, on quit and
on process exit. One request at a time per worker, up to two workers per host, a second only when a
request would wait; waiting requests start `fg` first.

## Trace

`WMUX_SSH_TRACE=1` in the environment wmux starts with writes one line per spawn and per worker start
and stop, to the console and `%APPDATA%\wmux\logs\main.log`:

    ssh-trace op=git:status loc=ssh prio=fg wait=0 ms=171 exit=0 out=1832 via=worker cold=1
    ssh-trace op=worker:start loc=ssh ms=612 workers=1 reason=first
    ssh-trace op=worker:stop loc=ssh reason=idle age_s=300

`loc=ssh|wsl` is where the call ran, `prio=fg|bg` who asked, `wait` the ms queued behind the cap, `via=worker|spawn`
which way it travelled (only where a worker is in play) and `cold=1` that it had to start, or wait for the
start of, a worker. `op` is from a fixed list (`list`, `read`, `write`, `upload`, `download`, `transfer`, `create`, `rename`, `delete`,
`git:batch`, `git:fingerprint`, `git:<subcommand>`). A worker start's `reason` is `first`, `click`, `warm` or
`restart`; a stop's is `idle`, `timeout`, `protocol`, `clear`, `quit`, `exit` or `closed-by-peer`.

A copy into or out of the explorer also writes one `op=transfer` line when it ends, with counts only:

    ssh-trace op=transfer dir=in sources=1 nopath=0 srcdirs=0 srczips=1 srczipdirs=0 srctemp=0 dirs=0 files=1 bytes=7 skipped=0 failed=0 err=none state=done ms=412

`sources` is what the user dropped (a folder is one), `nopath` the dropped items that were not files on disk (Windows
makes those up for the contents of an opened zip or an attachment; they are skipped, and a drop of nothing else says
so in the bar), `srcdirs`/`srczips`/`srczipdirs` how many sources were folders, were named `*.zip`, or were folders
named `*.zip`, and `srctemp` how many sat in the system temp folder or an archiver's extraction folder (Windows'
own zip folder unpacks to `%TEMP%\Temp1_<name>.zip`, 7-Zip to `7zE…`, WinRAR to `Rar$…`: what a file dragged out of
an archive's window looks like); `dirs`/`files`/`bytes` what was found under them, and `err` the first reason a file or the job failed
(`none` when nothing did). It answers "what did the copy actually receive?":
a `.zip` dropped from a normal folder is `sources=1 srczips=1 srctemp=0 files=1`; `srctemp>0`, or `srczipdirs>0`, or
a count of files far above what was dropped, means the items were unpacked by Windows or an archiver before they
reached wmux, and wmux copies them as they arrived (it never unpacks an archive itself).

A line never holds a path, file name, content, host or distro name, argument vector or stderr, so it can
be pasted into an issue.

## WSL folders

**Off by default.** Nobody sets a target for a WSL folder, so this route would change what a person sees
without their having asked for anything. It is on only when wmux starts with `WMUX_WSL_FAST=1`
(`wslFastRouteEnabled` in `git-view.ts`, the one switch: batch, gate, poll cache, worker and warm-up
together). Without it a WSL folder is what it was before ssh workspaces: one `wsl.exe -d <distro> --cd
<dir> --exec git` per command, re-run on every poll. With it, know the cost: a poll is answered from the
cache while the checkout's fingerprint is unchanged, backing off to 30 s, so a commit or a save made from
the workspace's own pane can show up to about 30 s late, and one `wsl.exe` per distro is started when the
workspace comes on screen.

With the switch on, a folder on `\\wsl.localhost\<distro>\...` goes through the same modules, keyed by the distro instead of
a host: one script batches its git commands (`wsl-local.ts` runs it as `wsl.exe -d <distro> --exec sh -c
<base64>`), the gate caps spawns per distro, the snapshot is keyed by distro and checkout, and one
persistent `wsl.exe` per distro serves the reads. It differs in a few places:

- there is no ssh and so no "unreachable": a batch, a fingerprint or a worker that does not answer is never
  an error of its own, and the caller's one-spawn-per-command `wsl.exe --exec git` says what is wrong;
- a distro that cannot run the batch (no `base64`, no `mktemp`) is left alone for five minutes;
- a Windows folder, a drive path, a worktree in another distro, an untracked file's diff and a folder that
  is not a repository do not use the batch;
- a save through wmux into the distro invalidates its snapshot (`noteWslWrite`).

The explorer's own listing and reading of a WSL folder is not on this layer; see `wsl-explorer.md`.

## Dropping files into the explorer

Files and folders dragged from Windows Explorer onto the folder view are copied into the folder under the
cursor (a file row means the folder holding it, the empty space below the tree the root). It works the same on a
Windows folder, a WSL folder and an ssh workspace; `explorer-transfer.ts` is the one engine and each place is a
`TransferBackend` (`explorer-transfer-backend.ts`).

- **It never holds the window.** The drop is answered with a job id at once and the copy runs in the main
  process. Progress (files, bytes, the name of the file being copied, never a path) is pushed to the window that
  started it at most every 100 ms; the bar under the tree has a Cancel.
- **Names that exist are asked about, never overwritten.** Replace, Keep both (`name (1).ext`) or Skip, with "do this
  for all conflicts". A dropped folder merges into a folder of the same name; only files inside it can clash. The
  answer is accepted only while the job is waiting for one, and only from the window that started it. A name that
  appears between the check and the write is caught again at the last step and asked about the same way.
- **A Cancel stops after the file in flight, and never undoes what is already copied.** The file being written leaves
  no trace (its temp file is removed), but the files and folders a cancelled drop had finished stay where they are:
  cancelling a large folder leaves a partial copy of it. There is no rollback.
- **Where a drop lands is the folder under the cursor,** which the tree highlights while you drag (a file row means the
  folder holding it), not the row that is selected; anywhere else in the panel it is the root.
- **Archives stay files.** Electron patches `fs` in the main process so that a path ending in `.asar` is read as a
  folder (and a malformed one throws "Invalid package"). The code that copies, downloads and fetches files takes
  its `fs` from `raw-fs.ts` (Electron's `original-fs`), so a dropped `app.asar`, or a folder holding one, is copied as
  the file it is and not walked into. The explorer's own listing (`explorer-fs.ts`) still uses the patched `fs`, so a
  folder that holds a broken `.asar` can fail to list (`read failed: Invalid package`).
- **What is copied.** Regular files and folders. Links, junctions and anything else are skipped and counted, and a
  dropped folder is walked without crossing a link. One file failing does not end the batch; an unreachable host
  does. The copy keeps a file's modified time on Windows and WSL folders.
- **The jail is the explorer's.** The destination is a relative folder under the pane's root, resolved through
  `resolveInRoot` for every file (a link swapped in for a folder between two files is refused), or through the
  remote jail walk for an ssh workspace. The window sends `File` objects, not paths: only the preload can turn one
  into a path.
- **Windows and WSL folders** are written through the file system (the WSL share for a WSL folder): a hidden temp
  file next to the target, then a rename, so a reader never sees half a file. A WSL folder starts its git polls'
  back-off over afterwards, as a save does.
- **ssh workspaces** send the file in 1 MiB chunks to a hidden `.wmux-upload.<id>` file in the destination folder
  and finish it with a rename (without Replace, a hard link that fails when the name exists). Each chunk is one
  `write` request, so it goes through the gate and is never re-run on a guess: when an answer is lost the temp file's size says
  whether the chunk landed, and only a chunk that did not is sent again, once. A chunk is only appended at the exact
  offset the temp file has reached. The trace shows each request as `op=upload`.

### Dragging entries out

Rows of the folder view can be dragged out to Windows Explorer, the desktop or another app. The operating system
drags files that exist on this machine, so both kinds of entry become one:

- **Windows and WSL folders**: the entry already is a file (or folder) here. The window cancels its own drag and
  main starts the OS drag (`webContents.startDrag`) from the path `resolveInRoot` gives, never from one the window
  named. A WSL folder is dragged from its share path. A link is not draggable.
- **ssh workspaces** (files only): the file is not here, so it is fetched first into a private temp copy, in 1 MiB
  `download` requests (`op=download` in the trace), behind the bar ("Getting … to drag out"). If the mouse button is
  still held when the file arrives, the drag begins there and then (the bar entry goes away); if it was let go first,
  the bar says the file is ready and the next drag goes out from the copy at once. A drag that has left the window is
  the operating system's and takes only files that exist, so a file cannot be pulled "when the drop lets go": that
  would need a native virtual-file provider, which Electron does not offer. Copies live in
  `%TEMP%\wmux-drag\<random>\<safe name>`, one folder per fetch; they are bounded (2 GB for a file, 4 GB in all, the
  one used longest ago goes first), trusted for five minutes (a file that changed on the host is fetched again),
  refused if the file shrinks under the copy, removed with their window and at quit, and a folder an earlier run
  left is cleared at the next start. Nothing listens on a port.
- **Download to…** (right-click an ssh file): the system's folder dialog opens in main, so the destination is the
  user's choice and nothing the window sends; the file is copied there behind the bar ("Downloading …", then "Saved
  …", with a Cancel). It goes to a hidden temp file in that folder and is renamed into place, so a Cancel or a failure
  leaves nothing behind; a name that is already there is never replaced (the copy takes `name (1).ext`). It is the way
  to get a large ssh file out without holding the mouse.
- A folder of an ssh workspace cannot be dragged out: it would have to be fetched whole first.

Cost, which `ssh-spawn-counts.test.ts` pins: a file of one chunk or less is two spawns (the chunk and the finish),
every further chunk one more, a folder made for a dropped folder one. Dragging a file out costs one spawn to size it and one per 1 MiB piece.

Throughput: every request is a round trip through `wsl.exe` and ssh, so a copy runs at about the size of one
request per round trip: measured at roughly 2 MiB/s for uploads on one machine (about 0.4–0.6 s per 1 MiB chunk,
against 30–100 ms for a listing). A copy into a WSL folder goes through the file share and does not pay that.

## What the argv validation is not

`set-ssh-target` needs the pipe token, so setting a target is the same trust as typing in a pane, and the
validation in `ssh-argv.ts` is there to parse the command, not to confine it. It refuses `LocalCommand`
and `PermitLocalCommand`; it does **not** refuse `-o ProxyCommand=...` or `-F <file>`, and an `argv[0]`
with a path runs the `ssh` at that path. Unlike a command typed in a pane, the target's ssh then runs
unseen and again on every view poll. Do not read the validation as a sandbox.

## The one git command that reads a file by name

Every git command of these views reads through the index or the object store, except an untracked
file's diff: `git diff --no-index -- /dev/null <file>` opens `<file>` on the host and follows a symlinked
directory wherever it points. `canonicalRemoteRelPath` checks the spelling only, so both scripts that run
a caller's git arguments (`GIT_SCRIPT`, `BATCH_SCRIPT`) walk that last argument first and refuse a symlink
in any segment with status 126 (`NO_INDEX_GUARD_SH`, `ssh-path.ts`): the explorer jail's rule.

## Follow-ups from the #468 review

How the review's non-blocking points were settled.

| Point | Settled as |
| --- | --- |
| A fish login shell on the direct route | **Fixed.** The direct route's command is `sh -c 'eval "$(echo <base64>|base64 -d)"'` (`loginShellNeutralCommand`, `ssh-command.ts`), so the account's login shell only sees base64 inside fixed single quotes, which sh, bash, zsh, fish and csh read the same way: a file name cannot be re-parsed by it. Needs `base64` on the host. The WSL route's `set -f;IFS=;eval ...` still needs a POSIX login shell: under fish it fails, it does not misparse, since only base64 reaches that shell. Tested with fish's reading of single quotes; not run with a real fish. |
| Two targets with the same alias reaching different hosts | **Fixed.** Same destination, port and checkout with a different connection (`-F`, `-J`, `-i`, options, WSL distro) is refused as `ambiguous_target` by `resolveRemoteIdentity`, never resolved to the first target. |
| Targets not cleared on a window close | **Fixed.** Only a closed workspace cleared its target. A target is now also dropped when the window that set it closes (`ssh-targets.ts`), unless another window has set one since. |
| `ControlPersist=300` leaves a master after wmux quits | **Fixed on quit:** `ssh -O exit` for each distinct WSL-route connection (`ssh-master.ts`; at most 8, 1.5 s each). **Not for a kill:** the master then lives up to 300 s; a shorter persist would end the worker's connection sooner too (they are tied by `SSH_CONNECTION_PERSIST_S`) and cost a new login after each short pause. Only the argument order was checked against OpenSSH 8.9, not a real sshd. |
| Create, rename and delete have no IPC handler | **Not wired.** The local Explorer has no such action either (no channel, no UI), so wiring them is a feature of its own, with a destructive IPC surface. `remoteCreateEntry`, `remoteRenameEntry` and `remoteDeleteEntry` stay in `ssh-explorer.ts` as the tested remote layer for it; no view calls them. |
| The direct route opens a new ssh login per poll | **Not changed.** The direct route uses `ControlMaster=no`; sharing a master there is a design change. The WSL route shares one master per host. |

## Known limits, and what is not verified

Everything here was exercised against a local `sh` and a counting stand-in for `wsl.exe`. Not verified
without Windows: that `wsl.exe` relays a long-lived stdin and stdout byte for byte for large payloads in
both directions, that the whole `wsl.exe -> ssh -> sh` chain ends when wmux is killed, how a real sshd
banner and a real ControlMaster behave under it, and every timing.

The remote host needs `base64`, `mktemp`, `wc`, `sed` and a POSIX `sh` for the worker; one that lacks
any of them fails the handshake and stays on spawns. A request that hangs is detected only by the call's
own timeout. The worker keeps a temp directory under `$TMPDIR` or `/tmp` while it lives.

Behaviour is pinned by `tests/unit/exec-gate.test.ts`, `exec-snapshot.test.ts`, `exec-worker.test.ts`,
`exec-git-batch.test.ts`, `exec-trace.test.ts`, `ssh-poll-session.test.ts`, `wsl-worker.test.ts`, `ssh-master.test.ts` and the two
spawn-count files above.
