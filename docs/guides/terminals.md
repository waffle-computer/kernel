# Attach a command to a terminal

Use a pseudoterminal (PTY) when the program needs line editing, a window
size or job control. The page holds the master. The command gets the slave
as its controlling terminal and starts a new session in the foreground.

## Connect input and output

This example uses an installed `cat` and a `WritableStream<Uint8Array>`
called `screen` supplied by your terminal renderer. Start reading before
sending input. Otherwise a full output queue can block the guest.

```ts
import type { RuntimeTerminal } from "@waffle-os/runtime"

async function send(tty: RuntimeTerminal, bytes: Uint8Array) {
  let offset = 0
  while (offset < bytes.length) {
    offset += tty.write(bytes.subarray(offset))
    if (offset < bytes.length) await tty.writable()
  }
}

const terminal = runtime.openTerminal({ cols: 80, rows: 24 })
try {
  const command = runtime.spawn("/usr/bin/cat", [], { terminal })
  const output = terminal.output.pipeTo(screen)
  const input = send(terminal, new TextEncoder().encode("hello\n\x04"))
  await Promise.all([input, output, command.result.finally(() => terminal.closeAndDrain())])
} finally {
  terminal.close()
}
```

In canonical mode the newline completes a line. Ctrl-D at the start of the
next line signals EOF to `cat`. With echo enabled, the screen can show the
line twice, once from the terminal and once from `cat`.

`write` returns the number of bytes accepted, possibly zero. Keep the
remaining bytes and serialize calls to `send` so keystrokes stay in order.
`writable()` rejects on close. `output` pulls bytes on demand and combines
the terminal's output and echo. Omit stdout and stderr capture options.

## A terminal without keys

`terminal: true` gives a command terminals for its output without a master
handle. Nobody can type there, so its input is over from the start. Every
read returns 0, in canonical mode and without it, whatever the program does
with its settings, and `poll` reports the terminal readable without
`POLLHUP`, because writing still works. This is a rule of Waffle. On Linux
the end of input is a key that somebody types, and a program that turns that
key off would wait for ever.

A `stdin` that you pass together with `terminal: true` is a pipe, and the
program reads it to its end. Only the outputs are terminals then. Each such
command takes up to two of the 32 terminals of a runtime while it runs. The
result of a command that finds none free is `start-failed` with `EAGAIN`.

## Resize and hang up

Call `terminal.resize(cols, rows)` when the grid changes. Both dimensions
must be integers between 1 and 65535. The defaults are 80 columns and 24
rows. The foreground process group receives `SIGWINCH` and can query
`TIOCGWINSZ`. Command exit leaves the master open for reuse. Even after
`command.result` settles, the PTY can still hold the last bytes a program wrote.

- Use `await terminal.closeAndDrain()` to keep those bytes. It hangs up the
  terminal and queues the remaining output in order before ending the stream.
  You can finish reading later. The promise settles even if nobody reads or
  a program still has the terminal open. Repeated calls return the same
  promise. Calling `close()` during the drain leaves it in progress.
  If you start the drain before calling `runtime.dispose()`, disposal waits
  for it to finish and you can read the stream afterwards.
- Use `terminal.close()` to hang up immediately and discard output still in
  the PTY. Bytes already in the stream stay readable.

Closing the master sends `SIGHUP` and `SIGCONT` to the session leader.
When the leader exits, the former foreground group gets both signals unless
the leader has acquired another controlling terminal. Cancelling the reader
alone only stops output consumption.

A command belongs to its terminal from the call of `spawn` on. If the
terminal closes before the program has started, `result` rejects and the
program never runs, as opening a terminal without a master fails on Linux.
If it closes later, the program gets `SIGHUP`. A terminal that you open
afterwards never gets a command that was meant for the closed one.

## Guest job control

A guest can allocate its own master at `/dev/ptmx`, open the corresponding
slave at `/dev/pts/N` and reach its controlling terminal through `/dev/tty`.
Use `tcgetattr` and `tcsetattr` from `<termios.h>` to change echo, canonical
editing or noncanonical `VMIN` and `VTIME` reads.

A new pair starts locked, as on Linux. Call `unlockpt` (or `ioctl(master,
TIOCSPTLCK, &zero)`) before opening the slave; until then the open fails with
`EIO`. `ioctl(master, TIOCGPTLCK, &locked)` reads the lock. `ls /dev/pts` lists
every pair, locked or not, beside the `ptmx` clone node. Slaves belong to the
user who opened the master and to the tty group (gid 5) with mode `0620`, so
`mesg n` style `chmod` and `fchmod` work for that user.

A shell uses `tcsetpgrp` to foreground a job's [process group](../processes.md#process-groups)
and takes the terminal back after the job stops or exits. With `ISIG` set,
the line discipline sends `SIGINT` for `VINTR`, `SIGQUIT` for `VQUIT` and
`SIGTSTP` for `VSUSP` to the foreground group.
