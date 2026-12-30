# Process and device files

The [default mount layout](../vfs.md#choose-a-root) exposes runtime processes
under [`/proc`](#proc) and character devices under [`/dev`](#dev).

## `/proc`

A directory listing of `/proc` shows process leaders by PID. `/proc/self`
resolves to the calling process. The kernel lists a process until it is reaped. PIDs can be reused.

| Path under `/proc/<pid>/` | Contents |
| --- | --- |
| `cmdline` | Arguments separated and terminated by NUL bytes. Long lists may be truncated. |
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
reports the state of the leader.

`/proc/<pid>/task/` lists the leader under its pid and each live sibling under its task id.
Each directory holds `comm`, `stat` and `status`. The first field of `stat` and the `Pid:` line
in `status` identify the thread. `Tgid:` identifies its process. Use `runtime_proc.thread_id()`
to get the public task id. The number returned by `wasi.thread-spawn` is local to the Wasm
image and can coincide with a different task's id.

You can also open `/proc/<tid>` directly. A listing of `/proc` shows only process leaders,
and `/proc/self` names the caller's leader. The numeric directory has the same entries as
a process directory, including `fd/` and the group's `task/` list. For example,
`/proc/15/task/11/../..` leads back to `/proc/15` while both tasks belong to the group.
Threads share credentials and the descriptor table. A thread leaves the list
when it reports its exit, even if its Worker remains available for reuse.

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
Start time counts ticks since boot, 100 per second. A successful `exec`
keeps the original start time. `vsize` reports linear memory in bytes.
`statm` uses the program's page count for both size and resident memory.
Browsers do not tell the kernel how many pages are resident.

`utime` reports [process CPU time](../host-abi.md#cpu-time) in ticks.
`cutime` counts reaped children and the descendants they reaped. A
`WNOWAIT` peek changes neither total. System time is unavailable, so
`stime` and `cstime` are zero.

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

- `/proc/uptime` and the start times in `stat` use the kernel boot clock.
- `/proc/loadavg` estimates load from the time programs spent running.
  Reading it updates the one-, five- and fifteen-minute averages for
  whole five-second intervals. In `/proc/stat`, `procs_running` and
  `procs_blocked` are placeholders set to 1 and 0.
- `/proc/meminfo` reports the kernel's shared memory size for `MemTotal`,
  `MemFree` and `MemAvailable`. These fields cannot tell you how much
  memory the browser has left. For the page's reservations, use
  [`runtime.sharedMemory.snapshot()`](../shared-memory.md#inspect-the-page).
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

An open process file can outlive the process. To read a fresh snapshot,
start at offset zero. A sequential read can finish a snapshot already
started, even after the process exits. Reading from a different offset
regenerates the text. If the kernel has no spare block to keep the text,
even a sequential read may see changes. A fresh lookup of a reaped
process fails with `ENOENT`.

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
| A regular file or directory | The opened name when known, or `/ (deleted)` when it was removed |
| A named FIFO | The FIFO's path |
| A pipe end | `pipe:[N]`, where N is the pipe's `st_ino`, which both ends share |
| A socket | `socket:[N]`, where N is the socket's `st_ino` |
| A pseudoterminal master | `/dev/ptmx` |
| A pseudoterminal slave | `/dev/pts/N` |
| `/dev/tty` | `/dev/tty` |
| `/dev/null` and other devices | The devfs path, such as `/dev/null` or `/dev/zero` |
| An `eventfd`, `timerfd`, `signalfd` or `epoll` descriptor | `anon_inode:[eventfd]`, `anon_inode:[timerfd]`, `anon_inode:[signalfd]` or `anon_inode:[eventpoll]` |
| An inotify instance | `anon_inode:inotify` |
| A process descriptor | `anon_inode:[pidfd]` |

The kernel uses the name the program opened when it knows that name.
Otherwise it can show another link to the same file.

Read generated process files to EOF even when `stat` reports size 0.
A whole-file read returns the rendered bytes. For `lseek` with `SEEK_END`,
`status` fails with `EINVAL`, while `cmdline` and the directories seek from zero.
The `fd` directory uses zero as its seek origin even when `stat` reports a descriptor
count or the process has been reaped. Other files use their reported size unless they
are sequence files, which reject `SEEK_END`.

### Command names and arguments

- `status` initially reports `Name:` as the requested executable's basename, cut at 15 bytes. Linux sets
  `comm` the same way, and a script keeps its own name. As on Linux, a newline in the name prints
  as `\n` and a backslash as `\\`, so a name cannot start a line of its own. Other bytes print
  as they are.
- `cmdline` holds argv, each argument ending in a NUL byte. Once the program resolves, it holds
  the argv the program runs with. For a `#!` script that is the interpreter, its argument and the
  script path.
- `exe` appears when the program resolves, just before it starts, and links to the file the
  program was loaded from. For a `#!` script that is the interpreter's file.

A zombie has an empty `cmdline`. The kernel shares 216 bytes between the
executable path and the argument list it keeps for `/proc`. A long command line can be cut short there even
though the program received every argument.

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
| `/dev/shm` | A separate tmpfs mount with mode `01777` for ordinary files in memory. |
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
kernel's boot clock.

See [terminal job control](../guides/terminals.md) and
[file sharing limits](../guides/shared-memory-files.md).
