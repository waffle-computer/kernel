# Processes and IPC

Use `run()` for collected output and `spawn()` for a live command. The page
owns the supervisor. A Preview 1 command executes in a guest worker, while a
trusted host command runs on the page.

## Running commands from the page

With [base installed](getting-started.md), pass input as bytes and inspect the
exit before using the output.

```ts
const { exit, stdout } = await runtime.run("/usr/bin/wc", ["-l"], {
  stdin: new TextEncoder().encode("one\ntwo\nthree\n"),
});
if (exit?.kind === "exited" && exit.code === 0 && !stdout.truncated) {
  console.log(new TextDecoder().decode(stdout.bytes).trim());
}
```

See [Run an installed Wasm command](guides/run-an-installed-command.md) for stdin streams, `programs: "guest"` (compiled modules), `onLeaderExit: "stop"`, and terminal mode (`terminal: true`).

## Supervisor, PIDs, and jobs

The process directory holds up to 1,024 simultaneously enrolled entries by default (configurable up to 65,536):

- **Reservation before launch.** A parent process reserves a child PID, snapshots `argv`, `env`, `cwd`, and inherited file descriptors synchronously, then lets the page-side broker launch the child worker asynchronously.
- **Jobs and process groups.** Processes belong to a job. Shells (such as Bash Web) use jobs to deliver foreground interrupts (`SIGINT`) and wait on entire pipelines cleanly.
- **Outcome tracking.** Every process terminates with a typed outcome: `exited` (code 0 to 255), `signaled` (signal number and wait status), or `start-failed` (`ENOENT`, `ENOTDIR`, `ELOOP`, `EACCES`, `ENOEXEC`, `EIO`, `EAGAIN`, `ENOMEM`).
- **Process observation.** Enabling `observeOperations: true` on `createRuntime()` captures bounded post-entry operation diagnostics, and `(await runtime.processes()).startStates()` inspects stuck launches. See [Process observation](process-observation.md) and [Process identity](#process-identity).

## Process identity

`createRuntime({ hostIdentity })` snapshots the embedder's `uid`, `euid` and
`hostname`. Supply both integer IDs in the range 0 through 4294967294 and a
nonempty hostname without ASCII whitespace or control characters. The default
is `null`. This metadata does not change [file permissions](permissions.md).

A launcher's `identity` describes the admitted execution row, its actual parent
and the runtime host. `processIdentity` is the logical PID and parent PID.
A child receives a new logical PID with the caller's logical PID as parent.
A `processKind: "thread"` member copies the caller's logical pair. A root has
parent 0. These IDs stay fixed after a parent exits.

Worker bootstrap reads the admitted transport. Without it both identities are
null. An externally launched root must carry the page's host identity alongside
its transport. Broker launches inherit the page snapshot. The
`@waffle-os/runtime/adapter/host` entry exports `createProcessIdentity`.

## Page-thread command contexts

`HostCommandContext` is distinct from `ProcessContext`. It contains no `WebAssembly.Module` and no adapter key. Its request and process-query rows contain copied metadata, never descriptors, environment from other processes, shared process controls, or a supervisor. Queries contain only live admitted processes under the command's captured root. The runner calls the normal executable-entry boundary and uses the existing signal and exit paths.

The runner owns its task and asynchronous stdio until physical cleanup completes. Logical exit revokes capabilities and aborts the callback's signal. A page callback may still be running after that point. Package removal and runtime disposal retain the callback and admitted I/O instead of treating logical exit as proof of physical stop.

## Wait for a child

| `waitpid` selector | Eligible children |
| --- | --- |
| Positive PID | That child |
| `-1` | Any child |
| `0` | Children in the caller's group |
| Less than `-1` | Children in group `-pid` |

`waitid` selects `P_PID`, `P_ALL` or `P_PGID`. Request exits with `WEXITED`,
stops with `WSTOPPED` and resumes with `WCONTINUED`. `WNOHANG` returns
without blocking. `WNOWAIT` leaves the event available for a consuming wait.
See [libc process calls](wasi-libc.md#process-calls).

## Process groups

Every process carries a POSIX process group ID (`pgid`) and session ID (`sid`) in the shared process directory, serialized by the process owner Worker (`proc/owner/groups.ts`). Process groups are orthogonal to Waffle jobs: moving a process between groups leaves its job unchanged, so `wait_job` and `kill_job` stay on the job.

- **Roots and host launches.** A runtime root leads its own session and group (`pgid = sid = root.pid`). By default, `runtime.run` and `runtime.spawn` inherit the runtime root's session and group, so the command may call `setsid()` or `setpgid(0, 0)`. A command attached to a [host PTY](guides/terminals.md) starts a new session and leads its foreground group. Separate runtime roots have isolated process directories and never see each other's groups.
- **Spawn attributes.** `SpawnRequest` accepts `pgroup` (`0` for a new group led by the child, or an existing `pgid` in the parent's session) or `setsid: true` (a new session and group led by the child; `setsid: false` normalizes to unset). Combining both effective attributes returns `EPERM`, and either effective attribute on a thread returns `EINVAL`. Membership is published atomically in the directory reservation turn before the child's Worker launches, and re-validated after `SPAWN_FDS` so an emptied group rolls back cleanly. Unreaped exited or signaled zombies keep their group alive until reaped; `start-failed` rows never join a group.
- **Changes and exec races.** `setpgid` and `setsid` follow POSIX rules across the logical process and all its threads under a directory coherence seqlock. Once a child's `exec` commits on the process owner, parent `setpgid` on that child returns `EACCES`; a failed `exec` never triggers `EACCES`.
- **Group signals.** `kill_group` (and patched libc `kill(0, sig)`, `kill(-pgid, sig)`, `killpg(pgid, sig)`) delivers catchable signals to each logical process's leader, including reserved children awaiting launch. The runtime root is excluded. Own-memory members never take over delivery when the leader exits. `SIGKILL` and terminating catchable deliveries retire every execution row of each targeted logical process (including typed threads in independent jobs) and reconcile through the same `signal-notice`/`signal-ack` host teardown path as per-PID signals. See [Process groups and sessions](host-abi.md#process-groups-and-sessions).

## Signals and cooperative interruption

A member spawned with `processKind: "thread"` uses separate memory. Only the leader can take a catchable signal. A member's `sigaction` or `signal` write fails with `EINVAL`. A query reports `SIG_IGN` if the leader ignores the signal and `SIG_DFL` otherwise. A pthread shares the leader's memory and can install handlers.

Waffle supports Linux signal numbers 1 to 31 and 34 to 64, including job-control stop and continue (`SIGSTOP`, `SIGTSTP`, `SIGTTIN`, `SIGTTOU`, `SIGCONT`, `waitpid` with `WUNTRACED`/`WCONTINUED`, `VSUSP` (`^Z`), background controlling-TTY enforcement, and orphaned-group `SIGHUP`+`SIGCONT`).

Use `alarm` or `setitimer` for interval timers, `timer_create` and `timer_settime`
for POSIX timers, and `clock_nanosleep` for interruptible sleeps.

A synchronous Wasm loop can keep the worker event loop busy. Waffle handles
interrupts during execution and during teardown.

1. **Binary interrupt rewriting.** Interruptible programs check a shared signal word at loops and call boundaries (including through standard Wasm SIMD instructions), so sending `SIGINT` or `SIGKILL` stops CPU-bound code promptly. Waffle's program packages, including everything in `@waffle-os/base`, ship prepared: their build adds the checks with `wafflify process`, and the loader checks their [receipt](host-abi.md#prepared-programs) instead of rewriting them. For programs registered from unprepared Wasm source bytes, Waffle adds the same checks itself when it loads them.
2. **Two-step fenced kills.** `kill()` immediately sets the process outcome, revokes its descriptors, and fences filesystem operations. Waffle calls `Worker.terminate()` only after the filesystem worker confirms the guest holds no shared-memory lock. Precompiled modules registered with `cooperative: true` skip rewriting and must poll or block on host calls.

## Pipes and `AF_UNIX` stream sockets

- **Pipes:** Each pipe is a 64 KiB shared-memory ring buffer supporting up to 16 writers and 16 readers by default. Writes that complete before another write starts are strictly ordered across processes. A read goes on across writes until its buffer is full or the pipe is empty. Nonblocking flags (`FDFLAG_NONBLOCK`), `poll_oneoff` readiness, and `EPIPE`/`SIGPIPE` follow POSIX rules.
- **Unix-domain sockets:** Guests in the same runtime can listen on and connect to pathname stream sockets (real VFS nodes like `/tmp/app.sock`) and Linux abstract names (`\0worker.sock`). Bytes travel over the same in-memory stream rings as loopback TCP. See [Unix-domain stream sockets](unix-sockets.md).

Pipe and FIFO reads differ from Linux in two cases, because Waffle takes no lock where Linux holds
the pipe's mutex:

- While another thread reads the same end, a read can return early. Its bytes are still
  consecutive: it stops at the first byte the other thread took.
- Once more than one process has held the read end, or a FIFO's read end was opened again while a
  writer held it, a relay hands each reader its bytes. While a writer is still open, a read returns
  what the relay already delivered, which can be less than the pipe holds. After the last writer
  closed, a read waits for a full delivery instead, or returns `EAGAIN` on a nonblocking end until
  that delivery makes the end readable again, also for an `EPOLLET` watch. A full delivery holds
  at most the pipe's capacity, so a larger read returns that much. Two cases leave the relay without
  the pages for a full delivery, and a read then returns the part it could deliver. One is a writer
  that stopped for good inside a write. The other is a FIFO that holds more than two pipefuls after
  its last writer closed, for example because writers kept coming back while nobody read: the relay
  stages at most two, and a full ring can come on top, so a FIFO holds about three pipefuls where
  Linux holds one.

Either way a read can come back short while the pipe still holds bytes. A program with an `EPOLLET`
watch may then wait for the next event, as `epoll(7)` allows: such a read gives the watch another
event, as if the bytes it left had arrived after it. So reading until a short read is enough, as on
Linux.

Pipe descriptors created by `runtime_proc.pipe` carry `FD_FDSTAT_SET_FLAGS`.
Use `fcntl(F_SETFL)` to change `O_NONBLOCK`, or ask libc's `pipe2` for
`O_NONBLOCK` and `O_CLOEXEC` at creation. A Unix stream can also carry regular
files and pipe ends via `SCM_RIGHTS`.

A pipe is writable, for `poll` and `epoll`, while a write of `PIPE_BUF` (4096) bytes goes in whole.
With less room a nonblocking write of that size fails with `EAGAIN`, and only a shorter one may still
go in. An `EPOLLET` watch of a write end reports once when a full pipe gets that much room. For an
`EPOLLET` watch of the read end, a write refused with `EAGAIN` is no new event, while on Linux it is.

A blocking write waits until every byte is in, on pipes, FIFOs, terminals and stream sockets, as on
Linux. It returns a smaller count only when something ended it after some bytes went in: a signal
handler that ran (also with `SA_RESTART`, since a restart would write those bytes twice), a canceled
thread, a socket's send timeout, an error, or the last reader's close. On a pipe that close also
raises `SIGPIPE`; on a socket or a terminal only the next write reports it. Another thread that
replaces the descriptor meanwhile does not change where the rest goes.

## Guest PTYs and host terminals

[Attach a command to a terminal](guides/terminals.md) shows how to handle
short writes, drain output and resize a PTY. The process owner maintains
the line discipline and foreground process group. The page retains the master handle.

Keep the unwritten suffix after a short write and wait for `tty.writable()`
before retrying. Close the master when the session ends. `terminal: true`
selects terminal-style stdio without giving the page a PTY master.
To show a terminal in another realm or another tab, share it with `shareTerminal` and grant it
to a [runtime view](guides/runtime-views.md). The view reads its output and types into it within
bounded windows, and the page's own UI keeps deciding its size until a view types.

## WASI threads, shared-memory groups, and dynamic linking

- **WASI threads:** Waffle implements a bounded `wasi_threads` host (thread spawn, join, TLS, shared progress, and aggregate stop over one declared backing). A pthread uses `wasi.thread-spawn` and shares linear memory. The runtime supervises Wasm atomic waits so a signal can interrupt a blocked thread.
- Any WASI thread can [replace the process with `exec`](host-abi.md#process-image-replacement). The new program keeps the PID and starts with a single main thread. In a prepared continuation command, any pthread can fork. Only that thread resumes in the child.
- **Shared-memory groups:** Multiple position-independent (PIE) guest processes can share one `shared: true` `WebAssembly.Memory`, keeping independent stacks, statics, heaps, and descriptors while communicating via native `memory.atomic.wait32` / `notify`. See [Memory groups](memory-groups.md).
- **Dynamic linking:** Optional `prepareLinkPlan` and `linkedWorkerHooks` (from `@waffle-os/runtime/adapter/host`) link a shared core with explicit PIC libraries on demand. See [Dynamic linking](linking.md).

## Fork via Wafflify

[Build and run a pthread or fork example](guides/threads-and-fork.md)
to compare the memory and launch requirements.

To use `fork()` in a Preview 1 command, build with the [continuation fork profile](wasi-libc.md), run `wafflify process --receipt`, and register the output bytes and receipt together with `installPrograms()`. The built-in launcher enables [continuation fork](host-abi.md#continuation-fork) automatically for eligible commands.

The parent and child resume at the same call site with separate copies of linear memory. The parent receives the child PID and the child receives zero. If the child will immediately run another executable, `posix_spawn()` avoids copying the parent's memory.

The [fork-to-exec profile](host-abi.md#fork-phase-1) uses `fork_begin`,
`fork_restore` and `fork_exit` for a constrained child path, as in
`@waffle-os/git-wasi`. A threaded continuation child must stick to async-signal-safe
operations until it calls `exec` or `_exit`. Neither profile supports memory
groups or graphics launches.
