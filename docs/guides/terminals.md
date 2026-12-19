# Attach a command to a terminal

Use a pseudoterminal (PTY) when the program needs line editing, a window
size or job control. The page holds the master. The command gets the slave
as its controlling terminal and starts a new session in the foreground.

## Connect input and output

This example uses an installed `cat` and a `WritableStream<Uint8Array>`
called `screen` supplied by your terminal renderer. Start reading before
sending input. Otherwise a full output queue can block the guest.

```ts
import type { RuntimeTerminal } from "@waffle-os/runtime";

async function send(tty: RuntimeTerminal, bytes: Uint8Array) {
  let offset = 0;
  while (offset < bytes.length) {
    offset += tty.write(bytes.subarray(offset));
    if (offset < bytes.length) await tty.writable();
  }
}

const terminal = runtime.openTerminal({ cols: 80, rows: 24 });
try {
  const command = runtime.spawn("/usr/bin/cat", [], { terminal });
  const output = terminal.output.pipeTo(screen);
  const input = send(terminal, new TextEncoder().encode("hello\n\x04"));
  await Promise.all([input, output, command.result.finally(() => terminal.close())]);
} finally {
  terminal.close();
}
```

In canonical mode the newline completes a line. Ctrl-D at the start of the
next line signals EOF to `cat`. With echo enabled, the screen can show the
line twice, once from the terminal and once from `cat`.

`write` returns the number of bytes accepted, possibly zero. Keep the
remaining bytes and serialize calls to `send` so keystrokes stay in order.
`writable()` rejects on close. `output` pulls bytes on demand and combines
the terminal's output and echo. Omit stdout and stderr capture options.
`terminal: true` alone gives terminal-style stdio without a master handle.

## Resize and hang up

Call `terminal.resize(cols, rows)` when the grid changes. Both dimensions
must be integers between 1 and 65535. The defaults are 80 columns and 24
rows. The foreground process group receives `SIGWINCH` and can query
`TIOCGWINSZ`. Command exit leaves the master open for reuse. When removing
a pane, call `terminal.close()` even if a read is pending. Closing the
master ends output and sends `SIGHUP` and `SIGCONT` to the session leader.
When the leader exits, the former foreground group gets both signals unless
the leader has acquired another controlling terminal. Cancelling the reader
alone only stops output consumption.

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
