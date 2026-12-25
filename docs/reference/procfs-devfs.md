# Process and device files

The [default mount layout](../vfs.md#choose-a-root) exposes runtime processes
under [`/proc`](#proc) and character devices under [`/dev`](#dev).

## `/proc`

A directory listing of `/proc` shows process leaders by PID. `/proc/self`
resolves to the calling process. Waffle reads the process owner's rows, so
an adopted root, spawned process or fork child appears when its row goes
live. A reaped process disappears.

| Path under `/proc/<pid>/` | Contents |
| --- | --- |
| `cmdline` | Arguments separated and terminated by NUL bytes, up to 4096 bytes. |
| `comm` | Task name followed by a newline. |
| `cwd` | Link to the working directory. |
| `exe` | Link to the executable once Waffle resolves it to a file. |
| `fd/N` | Link for open descriptor N, with [Linux's text](#descriptor-link-text). |
| `root` | Link to `/`, the root every path the process walks starts from. |
| `stat`, `statm` | Process statistics and memory estimates. |
| `status` | Named fields for state, IDs, credentials and thread count. |
| `task/<tid>/` | One thread's `comm`, `stat` and `status`. |

A [continuation fork](../host-abi.md#continuation-fork) publishes the child in the process
directory before either process returns from `fork()`. Both processes have their own image.

A borrowed Phase 1 child can read `/proc/self` and its own `/proc/<pid>` files between
`fork()` and `exec` or exit. It inherits its parent's process group and session. Other processes cannot look
up the reserved pid. Until `exec` or exit, the child runs in the parent's execution image.
That image's clock still charges the parent for unparked time. The child's `utime` and
`cutime` read zero during this interval. The child joins the directory listing at `exec` or
exit. After `exec`, its own image reports CPU time starting from zero.

### States and threads

`status` reports `State:`, `Tgid:`, `Pid:`, `PPid:`, `Uid:`, `Gid:`, `NSpgid:` and `NSsid:` for
the selected task. The process files show the leader's state, even if a sibling is running.
Each task directory shows that thread's state.

| State | Meaning |
| --- | --- |
| `R (running)` | The task is running or has no active wait to report. |
| `S (sleeping)` | The task is parked in a synchronous wait or the group is stopping. |
| `T (stopped)` | Every thread of the process has stopped for a job-control signal. |
| `Z (zombie)` | The process has exited and its parent has not reaped it yet. |

A task waiting on a pipe, socket or futex shows `S`. A task reading its own state sees `R`
while the kernel serves the read. A group stop takes precedence over individual waits.
In `stat`, `wchan` is 1 for a waiting task and 0 for a running task. The process file
reports 0 for this field when the process has multiple threads.

`/proc/<pid>/task/` lists the leader under its pid and each live sibling under its task id.
Each directory holds `comm`, `stat` and `status`. The first field of `stat` and the `Pid:` line
in `status` identify the thread. `Tgid:` identifies its process. Use `runtime_proc.thread_id()`
to get the public task id. The number returned by `wasi.thread-spawn` is local to the Wasm
image and can coincide with a different task's id.

You can also open `/proc/<tid>` directly. A listing of `/proc` shows only process leaders,
and `/proc/self` names the caller's leader. The numeric directory has the same entries as
a process directory, including `fd/` and the group's `task/` list. For example,
`/proc/15/task/11/../..` leads back to `/proc/15` while both tasks belong to the group.
Shared threads use their image's credentials and descriptor table. A thread launched with
`processKind: "thread"` has its own image, credentials and descriptors.

A shared thread appears once the process owner has published its id and the filesystem
has attached its lane. It leaves when the owner retires it, even if the Worker is still
stopping. Parked threads stay in the list. Only running images contribute to the running
count in `loadavg`.

`stat` field 20 and the `Threads:` line in `status` count the same members that `task/` lists.
A zombie keeps `comm`, `stat`, `statm`, `status` and its leader in `task/` until reap.
Its `fd` directory lists only `.` and `..`, even through a descriptor opened before exit.
The size of `fd` counts open descriptors, so it falls to zero on exit. After reap,
`fstat` on the held `fd` directory fails with `ENOENT`. A `cmdline`
opened before exit reads empty from then on, as Linux's does once the image is gone.

An unreaped child that did not lead its session keeps its terminal number and foreground
group in `stat`. A session detach or hangup clears both fields. Reattaching or reusing
the same terminal leaves the zombie detached.

### Time and memory accounting

`stat`, `statm` and `comm` have Linux's layouts (`fs/proc/array.c`). `stat` puts the name
between parentheses unescaped, so a reader splits the line after the last `)`, as procps does.
Its start time counts clock ticks (100 a second) since the filesystem kernel started, which
`/proc` treats as boot. The kernel stamps it from its own clock when a process starts, by spawn
or fork, and an `exec` keeps it. Preview 1 reports linear memory size on bind and observes
growth at the next host call. WASI threads share one linear memory, so any thread can publish
its new size while the leader sleeps. A typed thread has a separate execution row with no
procfs memory sample. It and its shared threads report zero pages. The sampler publishes
each change with one atomic update tagged with the PID and image generation. After 32,767
images of the same PID, memory reporting stops and the count reads zero. Exec still works.
A failed exec keeps the current image and count. `stat` gives its size in bytes as `vsize`.
Waffle uses this size in 64 KiB pages to estimate `rss`, since browsers do not report physical
residency.
`statm` uses that page count for size and resident. Its other five fields are zero, as in
[gVisor](https://github.com/google/gvisor/blob/c872f43d235bd46711bfe60a11b57f7ba148cf51/pkg/sentry/fsimpl/proc/task_files.go#L930-L937).
An image with no memory sample and a zombie report zero pages.

`utime` is the process's [CPU time](../host-abi.md#cpu-time) in 100 ticks per second: the time its
images spent running rather than waiting, kept across `exec`. While an image runs, `utime` also
shows its current stretch in microseconds from its directory CPU slot, so a busy loop is visible
before its first wait. An unconfirmed zombie preserves its final running stretch until the process
owner confirms the exit and folds it into the process and machine totals, so `utime` and
`/proc/stat` never drop across `SIGKILL` or lane detach. `cutime` includes children the process reaped by waiting, along with
their reaped descendants. A peek or an automatic reap adds nothing. Browsers expose no separate
kernel CPU time, so `stime` and `cstime` are always zero. Page fault counts are zero too.
For a process with a controlling terminal, `stat` reports the device number of
`/dev/pts/N` as `tty_nr` and the terminal's foreground process group as `tpgid`. Without a
controlling terminal these fields read 0 and -1.

### Task names

Writing to `/proc/self/comm` or `/proc/<pid>/comm` renames the process leader. To rename
one thread, write to `/proc/<tid>/comm` or `/proc/<pid>/task/<tid>/comm`. A shared thread
inherits its creator's name when the filesystem attaches it. Later writes change only
the selected task. A thread with its own program starts with that program's name. Each
write sets the name in `comm`, `stat` and `status` to the first 15 bytes or up to the
first NUL, whichever comes first. A trailing newline counts as part of the name.
The write returns the full byte count. `write(fd, "", 0)` clears the name and returns 0.
Reading `comm` then gives just a newline. Truncating the file, opening it with `O_TRUNC`
or calling `writev` with only empty vectors leaves the name intact.
The kernel checks the writer on every write. Writing another process's `comm` fails
with `EINVAL` even on an inherited descriptor. After reap, a write on a held descriptor
fails with `ESRCH`. Every other entry stays read-only.

After a thread exits, a fresh lookup of either path fails with `ENOENT`. An open file
can finish a read it started before exit. A new read at offset zero or a write to the
departed thread's `comm` fails with `ESRCH`.

### System files

The kernel generates these files for the runtime. CPU time and memory figures
are estimates based on guest activity and reservations.

- `/proc/uptime`, `/proc/stat`'s CPU lines and its `btime` use the runtime's boot clock, as process
  start times and every guest's `CLOCK_MONOTONIC` do, so `ps` computes the same start from `btime`
  and a process's start ticks, and a process's elapsed time is never negative. Each process slot contributes
  its active ticks to one virtual CPU, even after reap. The idle estimate subtracts those ticks
  from that CPU's uptime. The total CPU line sums the per-CPU ticks.
- `/proc/loadavg` samples runnable guest tasks every five seconds and reports the one-, five- and
  fifteen-minute averages with Linux's exponential decay. A delayed sample uses the current
  count for the elapsed intervals. The current numerator and `stat`'s `procs_running` count
  each executing thread once. A synchronous wait, including a blocked network call, stops
  that thread contributing to load. A guest reading these files waits for the filesystem
  reply, so the running count can be zero even for the reader. An asynchronous adapter
  waiting on a JavaScript promise still counts as runnable. A process with no active guest,
  including a page-hosted command root, counts once in the denominator only. The last pid,
  which `stat` also reports as `processes`, is the highest pid the kernel has run a process
  for. The kernel issues pids in order and never reuses them.
- `/proc/meminfo` reports the runtime's declared shared-memory budget as `MemTotal`. Each render
  subtracts the page's current reservations from that budget, with a minimum of zero, then
  rounds down to whole KiB. `MemFree` and `MemAvailable` both report this amount because Waffle
  has no estimate of reclaimable memory. Without a declared budget, all three fields report
  4 GiB, the address space of one wasm32 process. Other memory fields report zero.
- For `/proc/cpuinfo`, the filesystem kernel reads `navigator.hardwareConcurrency` once at startup in both
  browsers and Node. On Node 26 this equals `os.availableParallelism()`. The kernel reports one to sixteen
  processors, half the per-process limit of 32 secondary pthreads, even when threads are busy. `stat` lists one
  `cpuN` row per processor after the aggregate row. Each `cpuinfo` block contains only the
  `processor` number, starting at zero.
- `/proc/sys/kernel/pid_max` is one past the largest PID the kernel issues.
  `/proc/sys/kernel/osrelease` reports `6.18.0-waffle`.

The [Waffle libc profile](../host-abi.md#libc-profile-imports) reads that CPU count for both
`sysconf` processor queries and that release for `uname`. Plain Preview 1 links keep one CPU
and release `0.0.0`. [Threaded programs](../host-abi.md#threaded-program-imports) can also use the libc profile.

`pid_max` has Linux's mode 0644, but writing it fails with `EROFS`. The files Linux makes
`seq_file`s fail `SEEK_END` with `EINVAL`. The two `sys/kernel` files seek from their size of 0.

### Open files across exec and reap

A PID is never reused, so each `/proc/<pid>` entry belongs to one process for its whole life,
across `exec`. A file opened before the process is reaped fails a new render with `ESRCH`. Looking
up the path of a reaped pid, or listing a directory already open, fails with `ENOENT`. Across an
`exec`, `/proc` shows the old program until its filesystem context retires. It then shows the
new program's requested name and arguments, even before launch. A render captures the leader
and its threads together. If the leader, membership or selected image changes
during a render, the kernel takes a fresh snapshot. A change in the sampled wait state
also restarts a `stat` or `status` render.
If all eight attempts race a change, the call returns `EAGAIN` so other filesystem requests
can run.

An open `/proc` file keeps one render, like Linux's `seq_file`. A read at offset 0 renders the
whole file, and every later read of that open file, ranged or not, serves the same bytes until the
next read at offset 0. A shell reading `status` a byte at a time therefore sees one state of the
process, even if the process stops or execs meanwhile. A duplicated or inherited descriptor shares
the open file and its render. To see the process again, seek back to 0 or open the file again.
Once the process is reaped, the open file still finishes the render it holds. A new render fails
with `ESRCH`. A live lookup or stat refreshes the inode owner. A file, link or `task` directory held
across reap keeps that owner and its mode. The `task` directory has two links once all threads
are gone. The pid directory falls back to root ownership, as in Linux's `pid_getattr`. A held `cmdline`
still reports size 0, so `SEEK_END` returns 0.

An `exe`, `cwd` or `root` link reports size 0. A descriptor's `fd/N` link reports size 64 and mode
0500 for read, 0300 for write, 0700 for both or 0000 for search only. Neither size
measures the target. A held descriptor link keeps its size even after the descriptor
closes or the process is reaped. Reading either held link fails with
`ENOENT` for a zombie and `EACCES` after reap, following Linux 6.18. Linux 7.2 returns
`ENOENT` in both cases. A fresh path lookup after reap fails with `ENOENT`.

### Descriptor link text

`readlink` of `/proc/<pid>/fd/N` names the open file as Linux does. The text is a name and grants
nothing: opening `/proc/self/fd/N` or `/dev/fd/N` reaches the caller's own descriptor N, never the
file the text names.

| Descriptor | Link text |
| --- | --- |
| A regular file or directory | Its path now, from its first remaining name, or ` (deleted)` alone once it has none |
| A `memfd_create` file | `/memfd:<name> (deleted)` |
| A named FIFO | The FIFO's path |
| A pipe end | `pipe:[N]`, where N is the pipe's `st_ino`, which both ends share |
| A socket | `socket:[N]`, where N is the socket's `st_ino` |
| A pseudoterminal master | `/dev/ptmx` |
| A pseudoterminal slave | `/dev/pts/N` |
| `/dev/tty` | `/dev/tty` |
| `/dev/null` and other devices | The devfs path, such as `/dev/null` or `/dev/zero` |
| A synthetic `/etc` file | Its path, such as `/etc/hosts` |
| An `eventfd`, `timerfd`, `signalfd` or `epoll` descriptor | `anon_inode:[eventfd]`, `anon_inode:[timerfd]`, `anon_inode:[signalfd]` or `anon_inode:[eventpoll]` |
| A stream the host serves, such as the page's stdio | `anon_inode:[host-stream]` |

A `stat` of a terminal's text reports the descriptor's own device and inode, which musl's
`ttyname` checks. Linux keeps the name a file was opened by, so it can print an unlinked file's old
path or the name used to open a hard-linked file; Waffle prints the first remaining name or
` (deleted)` alone. A removed working directory reads ` (deleted)` the same way.

Random access differs from Linux on purpose. Linux renders again when `lseek` or `pread` moves to
an offset other than where the last read stopped. Waffle serves the kept render for every offset
but 0. Sequential readers, including `pread` at increasing offsets, see the same bytes either way.
The single rule keeps every non-zero offset of one open file consistent with the others and needs
no read position beside the file offset.

Read generated process files to EOF even when `stat` reports size 0.
A whole-file read returns the rendered bytes. For `lseek` with `SEEK_END`,
`status` fails with `EINVAL`, while `cmdline` and the directories seek from zero.
The `fd` directory uses zero as its seek origin even when `stat` reports a descriptor
count or the process has been reaped. Other files use their reported size unless they
are sequence files, which reject `SEEK_END`.

### Command names and arguments

A spawned child's row goes live when the process owner commits the spawn, a moment before the
page attaches the child and records the program it asked for. In that window the child shows its
parent's `Name:`, ids, `cmdline` and `exe` with an empty `fd/`, as a Linux child shows its parent's
image between `clone` and `execve`. A fork child that exits without exec keeps its own start time,
name and ids until its parent reaps it. Changes to the parent's image or credentials leave the
zombie's identity intact. A spawned child whose parent has exited is not listed until the attach,
and a file opened in the window answers `ESRCH` if the parent exits before the attach.
This is the only case where a live PID does. A new root appears once the owner
binds its context. A read never waits for the attach. After the kernel records the program, these entries describe its image.

- `status` initially reports `Name:` as the requested executable's basename, cut at 15 bytes. Linux sets
  `comm` the same way, and a script keeps its own name. As on Linux, a newline in the name prints
  as `\n` and a backslash as `\\`, so a name cannot start a line of its own. Other bytes print
  as they are.
- `cmdline` holds argv, each argument ending in a NUL byte. Once the program resolves, it holds
  the argv the program runs with. For a `#!` script that is the interpreter, its argument and the
  script path.
- `exe` appears when the program resolves, just before it starts, and links to the file the
  program was loaded from. For a `#!` script that is the interpreter's file. A registered program
  or host command loaded from no file, with no VFS lease, has no `exe`.

Until the program resolves, `readlink /proc/<pid>/exe` fails with `ENOENT` and `cmdline` holds
the argv the spawn asked for, much as a Linux child shows its parent's image between `fork` and
`execve`. The resolved record replaces the requested one whole, so a reader that sees `exe` also
sees the resolved `cmdline`. Only the page that runs the process can change its executable or argv.
Writing `comm` leaves both intact.

An embedder that runs its own guest as a root names that program with
`adoptRuntimeRoot(transport, { program: { executable, argv } })`. The children the root forks
then show that name and argv until they exec. A root that runs no guest of its own, such as a
command root, names none. `executable` must be a string and `argv` an array of strings, none
holding a NUL byte. Otherwise the adoption fails with `EINVAL` before anything is admitted. The
name takes effect only when the adoption completes, so a failed adoption leaves no name behind, and
a process that already runs a program keeps its own.

`cmdline` keeps at most 4,096 bytes, as Linux did before 4.2. A longer argv is cut there, so
`ps` shows the first 4,096 bytes and `pgrep -f` cannot match text past that point. The program
itself still receives its whole argv.

## `/dev`

| Path | Behavior |
| --- | --- |
| `/dev/null` | Reads return EOF. Writes discard the bytes. |
| `/dev/zero` | Reads fill the buffer with zeros. Writes discard the bytes. |
| `/dev/full` | Reads return zeros. Writes fail with `ENOSPC`, including empty writes. |
| `/dev/random`, `/dev/urandom` | Both fill reads with random bytes and accept writes without retaining the data. |
| `/dev/ptmx` | Opens a new pseudoterminal master. Root owns it, group tty (gid 5), mode `0666`. |
| `/dev/pts/N` | Names the slave for PTY number N. It belongs to the master's opener and group tty, mode `0620` until its owner changes it. Opening it fails with `EIO` while the pair is locked. |
| `/dev/pts/ptmx` | A clone of `/dev/ptmx` owned by root, group root, mode `0000`. Only root can open it. |
| `/dev/tty` | Opens the caller's controlling terminal. Group tty, mode `0666`. |
| `/dev/shm` | A separate tmpfs mount with mode `01777` for named shared files. |
| `/dev/fd` | Link to `/proc/self/fd`, the caller's descriptors. |
| `/dev/stdin`, `/dev/stdout`, `/dev/stderr` | Links to `/proc/self/fd/0`, `1` and `2`. |

A lookup that follows `/dev/fd/N`, `/dev/stdin`, `/dev/stdout`, `/dev/stderr` or
`/proc/self/fd/N` reaches the caller's descriptor itself, as Linux's magic links do, however the
path reaches the name; see [descriptor path behaviour](../host-abi.md#descriptor-path-behaviour).

Listing `/dev/pts` returns `ptmx` and every allocated pair's number, locked pairs
included, in name byte order. A pair leaves the listing when its master's last
descriptor closes.

For character devices, `stat`, `fstat` and directory entries report Preview 1
filetype 2 (`CHARACTER_DEVICE`). Libc reports `S_IFCHR` and `DT_CHR`.
Device timestamps use the page's mount time. Process start times use the
filesystem kernel's boot clock.

See [terminal job control](../guides/terminals.md) and
[shared-memory files](../guides/shared-memory-files.md) for examples.
