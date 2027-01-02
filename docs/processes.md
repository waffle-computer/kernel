# Processes and IPC

Use `run()` for collected output and `spawn()` for a live command. The page owns the runtime.
Several programs can share a Worker. Each has its own process identity
and file descriptors.

## Running commands from the page

With [wc installed](guides/install-program-packages.md), pass input as bytes and inspect the
exit before using the output.

```ts
const { exit, stdout } = await runtime.run("/usr/bin/wc", ["-l"], {
  stdin: new TextEncoder().encode("one\ntwo\nthree\n"),
})
if (exit?.kind === "exited" && exit.code === 0 && !stdout.truncated) {
  console.log(new TextDecoder().decode(stdout.bytes).trim())
}
```

See [Run an installed Wasm command](guides/run-an-installed-command.md) for stdin streams, `onLeaderExit: "stop"`, and terminal mode (`terminal: true`).

## Process identity

The page has a process of its own. Each command it starts leads a tree of
processes. A fork gives the child a new PID. Threads share their process's
PID and have individual thread IDs. A successful `exec` keeps the PID.
See [process observation](process-observation.md) for command results and
[process files](reference/procfs-devfs.md) for what a guest can inspect.

## Wait for a child

| `waitpid` selector | Eligible children              |
| ------------------ | ------------------------------ |
| Positive PID       | That child                     |
| `-1`               | Any child                      |
| `0`                | Children in the caller's group |
| Less than `-1`     | Children in group `-pid`       |

`waitid` selects `P_PID`, `P_ALL` or `P_PGID`. Request exits with `WEXITED`,
stops with `WSTOPPED` and resumes with `WCONTINUED`. A stop is reported once
no thread of the child runs any more. `WNOHANG` returns without blocking. `WNOWAIT` leaves the event available for a consuming wait.
See [libc process calls](wasi-libc.md#process-calls).

## Process groups

Shells put the processes of a pipeline in a group with `setpgid`.
A terminal sends interrupts to its foreground group. A command attached
to a page PTY starts a new session and leads its foreground group.

`command.signal(n)` sends an ordinary signal to the command's initial group.
`command.kill()` and signal 9 stop the entire command tree, including
children that changed groups. See [groups and sessions](host-abi.md#process-groups-and-sessions).

## Signals and cooperative interruption

Waffle delivers Linux signal numbers 1 to 31, including job-control stop and continue (`SIGSTOP`, `SIGTSTP`, `SIGTTIN`, `SIGTTOU`, `SIGCONT`, `waitpid` with `WUNTRACED`/`WCONTINUED`, `VSUSP` (`^Z`), background controlling-TTY enforcement, and orphaned-group `SIGHUP`+`SIGCONT`).

Use `alarm` or `setitimer` for interval timers and `clock_nanosleep`
for interruptible sleeps. Wafflify adds checks at loops and calls so
computing programs can yield and take signals. A program that a build
already prepared needs a [receipt](host-abi.md#prepared-programs).

## Pipes and `AF_UNIX` stream sockets

- A pipe carries one stream of bytes. Writes of at most `PIPE_BUF` (4,096 bytes) stay together.
- **Unix-domain sockets:** Guests in the same runtime can listen on and connect to pathname stream sockets (real VFS nodes like `/tmp/app.sock`) and Linux abstract names (`\0worker.sock`). Bytes travel over the same in-memory stream rings as loopback TCP. See [Unix-domain stream sockets](unix-sockets.md).

A pipe or FIFO has one unread stream. Readers consume bytes from the same queue, even
after a child inherits the read end or a FIFO reader closes and reopens. A nonblocking read takes
queued bytes immediately. Once the pipe is empty, it returns `EAGAIN` while any writer is open
and end of file after the last writer closes. Opening a FIFO writer again clears end of file.

Use `pipe2` for `O_CLOEXEC` or `O_NONBLOCK` at creation.
Use `fcntl(F_SETFL)` to change `O_NONBLOCK` afterwards.

A pipe is writable, for `poll` and `epoll`, while a write of `PIPE_BUF` (4096) bytes goes in whole.
With less room a nonblocking write of that size fails with `EAGAIN`, and only a shorter one may still
go in. An `EPOLLET` watch of a write end reports once when a full pipe gets that much room. Unix domain
stream sockets and loopback TCP have the same rule, while a Unix domain socket on Linux also reports
after each read when it had room all along. For an `EPOLLET` watch of the read end, a write refused with
`EAGAIN` is no new event, while on Linux it is.

A blocking write waits until every byte is in, on pipes, FIFOs, terminals and stream sockets, as on
Linux. It returns a smaller count only when something ended it after some bytes went in: a signal
handler that ran (also with `SA_RESTART`, since a restart would write those bytes twice), a canceled
thread, a socket's send timeout, an error, or the last reader's close. On a pipe that close also
raises `SIGPIPE`; on a socket or a terminal only the next write reports it. Another thread that
replaces the descriptor meanwhile does not change where the rest goes.

## Guest PTYs and host terminals

[Attach a command to a terminal](guides/terminals.md) shows how to handle
short writes, drain output and resize a PTY. The kernel maintains
the line discipline and foreground process group. The page retains the master handle.

Keep the unwritten suffix after a short write and wait for `tty.writable()`
before retrying. Close the master when the session ends. `terminal: true`
selects terminal-style stdio without giving the page a PTY master.
To show a terminal in another tab, share it with `shareTerminal` and grant it
to a [runtime view](guides/runtime-views.md). The view reads its output and types into it within
bounded windows, and the page's own UI keeps deciding its size until a view types.

## WASI threads and dynamic linking

- **WASI threads:** Waffle implements a bounded `wasi_threads` host (thread spawn, join, TLS, shared progress, and aggregate stop over one declared backing). A pthread uses `wasi.thread-spawn` and shares linear memory. The runtime supervises Wasm atomic waits so a signal can interrupt a blocked thread.
- Any WASI thread can [replace the process with `exec`](host-abi.md#process-image-replacement). The new program keeps the PID and starts with a single main thread. In a prepared continuation command, any pthread can fork. Only that thread resumes in the child.
- Processes have separate memories. Use [Unix stream sockets](unix-sockets.md) or pipes to exchange bytes.
- Use [`linkedSource`](guides/link-libraries.md) to join a program with its libraries.

## Fork via Wafflify

[Build and run a pthread or fork example](guides/threads-and-fork.md)
to compare the memory and launch requirements.

To use `fork()` in a Preview 1 command, build with the [continuation fork profile](wasi-libc.md), run `wafflify process --receipt`, and pass the output bytes and receipt together as `source` and `prepared`. Await [`installPrograms()`](guides/install-program-packages.md) before starting the command. The built-in launcher enables [continuation fork](host-abi.md#continuation-fork) automatically for eligible commands.

The parent and child resume at the same call site with separate copies of linear memory. The parent receives the child PID and the child receives zero. If the child will immediately run another executable, `posix_spawn()` avoids copying the parent's memory.
