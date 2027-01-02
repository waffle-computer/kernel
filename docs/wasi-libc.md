# Build C programs with Waffle libc

Use the sysroot that matches your runtime and target. The installer downloads the Waffle libc that
your runtime pins, for WASI SDK 35.0. The [version matrix](reference/compatibility.md#version-matrix)
shows which libc belongs to which runtime.

| Target or link choice                   | What it enables                                                                                                                                                                                                                           |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wasm32-wasip1`                         | Single-threaded Preview 1 commands                                                                                                                                                                                                        |
| `wasm32-wasip1-threads` with `-pthread` | Shared linear memory, pthreads and the libc profile                                                                                                                                                                                       |
| `waffle-process.o`                      | Kernel working directory, [file modes](permissions.md), descriptor inheritance, jobs, terminals, signals and timers                                                                                                                       |
| `waffle-main-envp.o`                    | Add at the final command link only for a three-argument `main(argc, argv, envp)`                                                                                                                                                          |
| `waffle-locks.o`                        | Advisory byte-range locks                                                                                                                                                                                                                 |
| `waffle-sockets.o`                      | TCP, loopback UDP and [Unix byte streams](unix-sockets.md)                                                                                                                                                                                |
| `libwasi-emulated-mman.a`               | `mmap` for private memory and for [files that programs share](guides/shared-memory-files.md)                                                                                                                                                         |

Start with [build and link](#build-and-link). See [process calls](#process-calls)
for search paths, waits and descriptor flags.

Over a Unix stream `sendmsg` and `recvmsg` carry bytes and
[open files](unix-sockets.md#open-files-in-messages).

## Inherited descriptors

Use `fd_prestat_get` to identify preopened directories. The standard streams
may be closed, and a child can inherit descriptors beyond them. Never
assume descriptor 3 is the root.

With `waffle-process.o`, the kernel resolves absolute and relative paths, and
libc keeps no list of preopens. Closing the preopen leaves the root and the
working directory in place. A plain link resolves names against its own list.
It updates the list on close, on duplication over a preopen and on renumber.
Direct WASI calls bypass those updates. See [the host ABI](host-abi.md#libc-profile-imports).

## Why libc must be rebuilt

Unchanged wasi-libc resolves every path itself, against the root it finds among its descriptors. Waffle gives such a program that root [however it was started](host-abi.md#the-root-preopen), also with an inherited fd 3. Its working directory begins at `/`, whatever the working directory of its parent is. Link with Waffle libc for a program that begins where its parent is.

## Choose a fork profile

Use continuation fork to call `fork()` in single-threaded programs and programs with pthreads.
With `@waffle-os/runtime/tooling`, pass `forkProfile: "continuation"` to
`wasiBuildConfiguration`, `verifyWasiGuest` and `stageProgram`. Verify the linked module
before preparation and supply a Wafflify preparation step when staging. Use the same
target for the sysroot, compiler and verifier.

In the threads sysroot, `pthread_exit(value)` runs cleanup handlers in reverse order,
then thread-specific destructors. A joiner receives `value`. If main exits this way,
other threads keep running until the last one exits. Main waits until then, and a signal
sent to the process goes to a live thread that does not block it.

A secondary thread that finishes calls `runtime_proc.thread_exit` after it takes the thread list
lock and before it wakes a joiner, so a `pthread_create` made right after `pthread_join` returns
finds the thread's place free, as on Linux (see [thread limits](host-abi.md#thread-limits)).
`pthread_getname_np` and `pthread_setname_np` are in `libc.a` and read and write
`/proc/self/task/<tid>/comm`. They use the file only when `fstatfs` reports a procfs, and fail as
a missing procfs does otherwise.

`pthread_cancel` is deferred cancellation, as in musl. A request acts only at a cancellation point:
the blocking reads, writes, opens, waits, sleeps, polls, socket calls, `pthread_cond_wait`,
`sem_wait`, `pthread_join` and `pthread_testcancel`, either when it is pending as the point starts or
when it interrupts the point's wait. A call that has completed returns its result and the request
acts at the next point, and `PTHREAD_CANCEL_ASYNCHRONOUS` also acts only at points. A canceled
thread runs its cleanup handlers and thread-specific destructors, and `pthread_join` returns
`PTHREAD_CANCELED`. Canceling another thread, like `pthread_kill`, needs `waffle-process.o`; without
it both return `ENOSYS`. The [libc README](https://github.com/waffle-computer/wasi-libc/tree/48c82668d8b07c8094f6158f5eea99eaa14f1e0b#readme)
lists every point.

Every thread runs as `SCHED_OTHER` at priority 0, because a program cannot change how a browser
schedules its threads. The `sched_*` scheduler calls, `pthread_getschedparam`,
`pthread_setschedparam` and `pthread_setschedprio` report that, accept a request for it, and refuse
any other policy or priority with the error an unprivileged Linux thread gets. Linux would grant
`SCHED_BATCH`, `SCHED_IDLE` and `SCHED_RESET_ON_FORK`; here they fail with `EPERM`. The `sched_*`
calls that take a process ID accept 0 and, with `waffle-process.o`, the caller's own process or
thread ID. Another process's ID fails with `EPERM`, even to read its policy, which Linux allows.
`pthread_create` checks the attributes' policy only with `PTHREAD_EXPLICIT_SCHED`. The headers
declare these calls, so a program that defines its own static versions must remove them.

- For [continuation fork](host-abi.md#continuation-fork), define
  `_WAFFLE_CONTINUATION_FORK`, link `waffle-continuation-fork.o` and prepare
  the final module with Wafflify. Parent and child resume at the call site.
  `pthread_atfork` runs prepare handlers newest first, then parent or child
  handlers oldest first. For a threaded command, use the threads sysroot
  with `-pthread` and follow the [child restrictions](host-abi.md#continuation-fork).

### Start a child in a function

On `wasm32-wasip1-threads`, include `<wasi/waffle_fork_call.h>` and call
`__waffle_fork_call(child, argument)` to [start a child](host-abi.md#a-child-that-begins-in-a-function)
without selecting a fork profile or linking a fork object. Only the parent returns from the call.
It gets the child's PID, or -1 with `errno` set on failure.

The child runs `int child(void *argument)` in a copy of the parent's memory and exits with the
function's return value. Only the calling thread survives in the copy, with its thread-local data.
The same `pthread_atfork` handlers run as for `fork()`. In a signal handler the call fails with
`ENOSYS`. If another thread holds the list of open streams or the `syslog` lock, changes or syncs a
shared mapping, or is in `mremap`, libc retries up to 1,000 times, a millisecond apart, before
returning `EAGAIN`. Other waits have no time limit.

The call needs no continuation transform. For a page's own program with other threads, still
prepare the program with Wafflify so the kernel can stop those threads for the copy. Otherwise
a thread in an atomic wait for a lock the caller holds can keep the call waiting forever.

## Process calls

For a bare executable name, `posix_spawnp` searches the caller's `PATH`, even when `envp`
sets a different value for the child. To choose the search path explicitly, link
`waffle-process.o` and call `__waffle_spawnp_with_path` from `<spawn.h>`. Pass the same
arguments as `posix_spawnp`, followed by the search path. Only `envp` sets the child's
environment.

Pass `NULL` for an absent `PATH` to search `/bin:/usr/bin`. An empty string searches only
the child's working directory. Each empty component in a list such as `:/usr/bin` also
selects that directory. The kernel applies file actions once before resolving a bare name.
A slash in the name bypasses search. If the kernel denies access to a candidate and the
remaining candidates are missing, the call returns `EACCES`.

`execvp`, `execvpe` and `execlp` search the caller's `PATH` in libc and call `execve` for each candidate.
A file that the kernel refuses with `ENOEXEC`, such as a script without a `#!` line, starts with `/bin/sh`,
as with glibc. The shell's arguments are listed on the stack: about 15,000 fit into the default 64 KiB, and
a longer list fails with `E2BIG`. `execv`, `execve`, `posix_spawn` and `posix_spawnp` return `ENOEXEC`.

`sysconf(_SC_ARG_MAX)` is [what the kernel takes](host-abi.md#start-records) for the arguments and the
environment of a new program, 2 MiB. `<limits.h>` has no `ARG_MAX`, as with glibc, and `<sys/param.h>` has
no `NCARGS`.

`getpid` and `getppid` report the process and parent IDs. Use
[process groups](host-abi.md#process-groups-and-sessions) to manage a
pipeline. A call to `kill` with signal 0 tests the target without delivering a signal.

`wait`, `waitpid` and `waitid` use [the same wait operation](host-abi.md#typed-wait-results).
Inspect the status with `WIFEXITED` before `WEXITSTATUS`, or `WIFSIGNALED`
before `WTERMSIG`. With `WNOHANG`, `waitpid` returns 0 if a matching child
exists but has no report. `waitid` clears `si_pid` in that case.
Use `WNOWAIT` with `waitid` to inspect the status without consuming it.
`waitpid`, `wait3` and `wait4` take `__WALL`, which changes nothing here. `__WNOTHREAD` works only without
threads, and `__WCLONE` fails with `EINVAL`.

GNU and BSD builds also expose `wait3` and `wait4`. They include the child's
CPU time and that of descendants it reaped. A failed `posix_spawn` leaves no
child to reap.

`POSIX_SPAWN_SETSID` and `POSIX_SPAWN_SETPGROUP` give the child a session or a process group before its file actions run. A group outside the child's session is `EPERM`, a negative one `EINVAL`, and both flags together `EPERM`, as on Linux.

`clock_gettime` reads the CPU time of the caller's own process and thread through
`CLOCK_PROCESS_CPUTIME_ID` and `CLOCK_THREAD_CPUTIME_ID`. No call can sleep on these clocks or set a
timer on them. With `-lwasi-emulated-process-clocks`, `clock`, `times` and `getrusage` tell the CPU time
of the process. `times` and `getrusage(RUSAGE_CHILDREN)` also report the CPU time
of children the process waited for. All CPU time counts
as user time because a browser does not report system time separately.

`system` runs `/bin/sh -c` the same way as `popen`. Without `waffle-process.o` it fails with `ENOSYS`, and `system(NULL)` returns 0.

`<sys/inotify.h>` declares `inotify_init`, `inotify_init1`, `inotify_add_watch` and `inotify_rm_watch`. A program that calls none of them imports nothing for them.

`isatty` asks for the settings of the terminal, so it returns 0 with `EIO` after a hang-up. Without `waffle-process.o` it looks at the file type.

`popen` and `pclose` are musl's. `popen` runs `/bin/sh -c` through `posix_spawn`, and `pclose` returns
the child's wait status. Without `waffle-process.o` both fail with `ENOSYS`.

Named semaphores are unavailable. Check [the import index](host-abi.md#import-index)
before depending on an interface declared in the sysroot.

`pipe2` accepts `O_CLOEXEC` and `O_NONBLOCK`, alone or together. Any other flag returns `EINVAL` before a pipe is created, including `O_DIRECT` and `O_EXCL`, which Linux uses for packet and notification pipes. `dup2(fd, fd)` checks `fd` and changes nothing, so close-on-exec stays as it was. `dup` and `dup2` clear close-on-exec on the new descriptor, and `dup3` sets it when asked. `fcntl(F_DUPFD)` returns `EMFILE` when no descriptor at or above the minimum is free.

Use `O_CLOEXEC` to set close-on-exec during the open.
`waffle-process.o` supplies the open hook. The public C value stays `0x20000000`. The hook sets the `0x40` flag in `runtime_fs.path_open_mode`, including for read-only opens. The runtime installs the descriptor and its flag together, so a sibling that spawns sees either no descriptor or a marked one.

### Wait for many descriptors

`poll`, `ppoll`, `select` and `pselect` keep lists of up to eight entries on the stack. They
allocate longer lists on the heap and return `ENOMEM` if allocation fails. A signal handler
that leaves the wait with `siglongjmp` or exits the thread can leak that allocation.

With `waffle-process.o`, more than 1,024 entries fail with `EINVAL`. The kernel also limits
a wait to 1,024 subscriptions. Each direction and the timeout count separately, so 512
descriptors watched for both reading and writing fit only without a timeout.

## Signals

On wasm32, `SIG_DFL`, `SIG_IGN` and `SIG_ERR` have the handler values 0, 0xfffffffe and
0xffffffff. Language bindings can use these constants directly. A real handler can occupy
function table slot 1. Rebuild commands that referenced the old `__SIG_IGN` or `__SIG_ERR` symbols.

The kernel delivers signals 1 through 31. Libc reserves 32 through 34
for threads. The headers also declare real-time signals and `sigqueue`.
**`sigqueue` is unavailable.** Its wrapper returns `-1` with `errno` set to
`ENOSYS`, even for a standard signal such as `SIGINT`. A program can install a handler for a
real-time signal, but nothing can send one: `kill` and `pthread_kill` fail with `EINVAL`, and
`raise` with `ENOSYS` on the main thread and `EINVAL` on others. `raise(0)` sends nothing and returns 0.

Include `<signal.h>` for the signal calls and `<unistd.h>` for `pause`.
You do not need `_WASI_EMULATED_SIGNAL`. The `sigset_t` type uses musl's
128-byte layout. The patched `libc.a` supplies the following calls.

| Use | Functions |
| --- | --- |
| Set actions and masks | `sigaction`, `signal`, `sigprocmask`, `pthread_sigmask` |
| Send or wait | `raise`, `abort`, `sigpending`, `sigsuspend`, `sigtimedwait`, `sigwaitinfo`, `sigwait`, `pause` |
| Manage a set | `sigemptyset`, `sigfillset`, `sigaddset`, `sigdelset`, `sigismember` |
| Describe a signal | `psignal`, `strsignal` |
| Threads target | `pthread_kill`, `pthread_cancel` |

### Delivery and restart

Each thread inherits its creator's [mask](host-abi.md#signal-mask).
`pthread_sigmask` changes only the caller's mask. `pthread_kill` targets
one thread. A handler blocks the signals in `sa_mask` and, unless it sets
`SA_NODEFER`, its own signal.

The kernel tracks dispositions, pending signals and masks. Libc protects
its handler table with `sigaction_lock` and defers dispatch while changing
it. Linking `sigaction` or `signal` pulls in `waffle-signal-dispatch.o`,
which exports `__waffle_signal_dispatch() -> i32`. A stock WASI link or
a program using only `raise` or `abort` needs neither this export nor
`runtime_proc.claim_signal`.

The kernel checks for [due handlers](host-abi.md#host-driven-signal-dispatch-and-syscall-restart)
as a system call returns. If libc deferred dispatch while updating preopens,
the working directory, thread state or the allocator, it retries after
the outermost unlock. A signal arriving later can wait until the next
delivery point. In a threaded program, `fork` in a handler fails with
`ENOSYS` before the prepare callbacks run.

- Before any bytes move, `SA_RESTART` can restart a blocked `read` or
  `write`. After a partial transfer, use the byte count to resume.
- `SA_RESTART` can also restart `flock`, `F_SETLKW`, child waits,
  terminal ioctls and untimed `connect`, `accept4`, `recv` and `send`.
  A socket wait with a timeout can return `EINTR` even with `SA_RESTART`.
- `poll_oneoff`, `ppoll` and `pselect` can return `EINTR` regardless of
  `SA_RESTART`. With `waffle-process.o`, `ppoll` and `pselect` install a
  [temporary mask](host-abi.md#masked-poll) for the wait. Without that
  object they ignore the mask.
- On the threads target, a handler interrupts `sem_timedwait` even with
  `SA_RESTART`. For `sem_wait`, the first handler decides whether to
  restart. An interrupted wait takes no unit. Mutexes, condition variables,
  read-write locks, barriers and `pthread_join` keep waiting.
- Changing the action of `SIGKILL` or `SIGSTOP` fails with `EINVAL`.
  Masking either signal has no effect. Querying it gives the default action.
  The kernel handles `SIGTSTP`, `SIGTTIN`, `SIGTTOU` and `SIGCONT` for
  [terminal job control](guides/terminals.md#guest-job-control).

`abort()` ends a Waffle command with `SIGABRT`. `abort.c` calls a weak `__waffle_abort` hook defined in `waffle-abort.o` (kept separate from `waffle-signal.o` and `waffle-signal-dispatch.o` so linking `waffle-process.o` or `waffle-fork.o` without `sigaction()` emits no `__waffle_signal_dispatch` export or `claim_signal` import). The hook raises `SIGABRT`, which runs an installed handler only when `SIGABRT` is deliverable (not blocked or ignored), then calls `runtime_proc.signal(SIGABRT, RP_SIGNAL_ABORT)` (see [the host ABI](host-abi.md#signal-mask)), which ends the process by `SIGABRT` whatever the handler, disposition or mask, as Linux guarantees. `abort()` never blocks signals or writes the `actions[]` table, so it cannot race another thread's `sigaction`. A program linked without `waffle-process.o`, `waffle-fork.o`, or signal calls leaves the hook unresolved: its `abort()` stays a trap and it imports nothing from `runtime_proc`.

`-D_WASI_EMULATED_SIGNAL` changes nothing, and `libwasi-emulated-signal.a` stays as an empty archive. Programs and build systems that still pass `-lwasi-emulated-signal` link unchanged and get the `libc.a` implementations.

## Files and system information

- `O_PATH` takes `O_SEARCH`'s bit, and `O_SEARCH` and `O_EXEC` open path-only too, as in musl on
  Linux. A path-only open keeps only `O_DIRECTORY`, `O_NOFOLLOW` and `O_CLOEXEC`, so
  `O_PATH | O_RDONLY` works as it does on Linux, and opens no device. See
  [path-only descriptors](host-abi.md#path-only-descriptors) for what the descriptor allows.
- `<sys/statfs.h>` and `<sys/vfs.h>` declare `statfs` and `fstatfs`. See `<linux/magic.h>` for Linux
  filesystem types. A [saved volume](storage.md#room-on-the-disk) has its own `f_type`, `0x46464157`.
  Libc derives `statvfs` and `fstatvfs` from the same records as musl does, and
  `sysinfo` fills Linux's 32-bit record. All five need `waffle-process.o` and fail with `ENOSYS`
  without it.
- With `_GNU_SOURCE` or `_BSD_SOURCE`, `<stdlib.h>` declares `getloadavg`. It reads the guest's
  one-, five- and fifteen-minute load averages in one `sysinfo` call. If that call fails,
  `getloadavg` returns -1 and leaves the output array untouched.
- With `waffle-sockets.o`, `getifaddrs` lists only the guest's `lo` addresses, `127.0.0.1/8`
  and `::1/128`. Release each list with `freeifaddrs`. Without the sockets profile the call
  clears the output pointer and fails with `ENOSYS`. IPv6 zone IDs still have to be numeric.
- `<sys/mount.h>` has musl's constants, and `mount`, `umount` and `umount2` fail with `EPERM`: only
  the page mounts filesystems. `<utmp.h>` and `<utmpx.h>` are musl's, with no records.
- `<sys/random.h>` declares `getrandom` and `GRND_NONBLOCK`, `GRND_RANDOM` and `GRND_INSECURE`, all of
  which read the host's `random_get`, which never blocks.
- `<sys/resource.h>` declares `rlim_t`, `struct rlimit` and the `RLIM_*` and `RLIMIT_*` constants
  without `_WASI_EMULATED_PROCESS_CLOCKS`; `getrusage` still needs that flag. `<dirent.h>` no longer
  declares `opendirat`, so a program can define its own.
- `getrlimit`, `setrlimit` and, under `_GNU_SOURCE`, `prlimit` read and set the limits the kernel
  keeps for the calling process (see [resource limits](host-abi.md#resource-limits)). Libc keeps
  `RLIMIT_STACK` itself, because the linker fixes the stack's size: both limits start at that size and
  the hard limit cannot be raised. `sysconf(_SC_OPEN_MAX)` reads the `RLIMIT_NOFILE` soft limit. All of them need
  `waffle-process.o`. `_SC_CHILD_MAX` reads the soft limit of `RLIMIT_NPROC`, and `_SC_PHYS_PAGES` and
  `_SC_AVPHYS_PAGES` read `sysinfo`. Without the object these are -1. `_SC_THREAD_KEYS_MAX` is 128.
  `_SC_RTSIG_MAX`, `_SC_MINSIGSTKSZ` and `_SC_SIGSTKSZ` are -1.
- With `waffle-locks.o`, `lockf` sets the same record locks as `fcntl`, from the current position. Without it
  both fail with `ENOTSUP`.
- `struct dirent` has `char d_name[256]`, so a record of `readdir` can be copied as a whole struct.
  A record of `scandir` is only as long as its name. Copy `d_name` from it as a string.
- `__wasilibc_nocwd_openat_nomode` of `<wasi/libc-nocwd.h>` creates a file with mode 0666 less the umask, as
  `fopen` does.
- `pathconf` and `fpathconf` answer with constants and don't look at the file. There is no largest transfer
  size, and `_PC_LINK_MAX` is 127, as glibc says for a tmpfs.
- Threads share a heap. A thread waiting for the default allocator's lock tries briefly, then
  sleeps until another thread releases the lock.
- `<malloc.h>` declares `memalign`, as does `<stdlib.h>` under `_GNU_SOURCE` or `_BSD_SOURCE`.
- `getpriority(PRIO_PROCESS, 0)` returns the caller's fixed nice value of zero.
  With `waffle-process.o` the caller can also pass its own PID or thread ID.
  `setpriority` accepts zero for the caller. A negative nice value fails with `EACCES`
  and a positive one with `EPERM`. Both calls reject `PRIO_PGRP` and `PRIO_USER` with `ENOTSUP`.

## Options, names, letters and times

- When the target encoding lacks a character, `iconv` returns `(size_t)-1` with `EILSEQ`.
  The output holds the converted prefix and the input pointer still points at the missing
  character. A full output buffer takes precedence and gives `E2BIG`.
- Use `CP932` (also `Windows-31J` or `MS932`) for Japanese Windows file names. It includes the
  NEC and IBM characters such as `①`, `㈱` and `髙`, and the private range U+E000 to U+E757.
  Both `CP932` and `SHIFT_JIS` decode bytes 81 5F as the fullwidth backslash `＼`.
- `getopt`, `getopt_long` and `getopt_long_only` move options ahead of operands, as with glibc. They stop at
  the first operand when `POSIXLY_CORRECT` is set or the option string starts with `+`.
- `program_invocation_name`, `program_invocation_short_name` and `__progname` are set before the program's
  constructors run. Without arguments they are empty strings. The functions of `<err.h>` print that name.
- `strftime` and `wcsftime` read a format as glibc does, with `%k`, `%l`, `%P`, the flags `-`, `_`, `0`, `^`
  and `#`, and a width for every letter.
- `towupper(L'ß')` is `ß`, as with glibc, because `ẞ` is a byte longer in UTF-8. `fnmatch` with `FNM_CASEFOLD` and
  `regcomp` with `REG_ICASE` match the two with each other.
- A rule in `TZ` can change the clock at any hour from -167 to 167, as in `IST-2IDT,M3.4.4/26,M10.5.0`. Zone
  files of version 1 to 4 are read, without their leap seconds.

## Build and link

For C++20 commands, see [Build with CMake or clang++](cpp.md).

Use `node_modules/@waffle-os/runtime` for an installed package or
`packages/waffle` from the repository root. The installer reads its own
sysroot pin. Choose a new output directory for each target.

`scripts/build-wasi-libc.sh` needs wasi-sdk **35.0**, Node.js, Python 3, Linux `setsid` and GNU `timeout`. Set `WASI_SDK_PATH` to the SDK directory or put its `bin` directory on `PATH`. An explicit path takes precedence. The 35.0 archive identifies its build as `35.0+m` on the first line of `VERSION`. The installer checks that line and the libc and LLVM revisions against the pin. In GitHub Actions (`GITHUB_ACTIONS=true`), a cold `CI_RELEASE_CACHE` requires `GITHUB_TOKEN`.

By default the installer downloads only the C archive. Pass `--cpp` to add the matching libc++ headers and static libraries, built from LLVM 23.1.6 at `5b10d2d74929eae78912771222c9855af97496f4` against Waffle's C headers. This keeps `O_CLOEXEC` consistent across C and C++. With the process profile, `opendir` now opens directory streams close-on-exec, including those used by `std::filesystem::directory_iterator`.

For offline builds set `WAFFLE_WASI_LIBC_ARCHIVE` to the C tarball and, with `--cpp`, `WAFFLE_WASI_CXX_ARCHIVE` to the C++ tarball. The installer checks each SHA-256 digest, rejects overlapping files and verifies the files listed in `share/<target>/sysroot-outputs.txt` and, for C++, `cxx-sysroot-outputs.txt`. It stages all files in one sibling directory and publishes a single sysroot with `renameat2(RENAME_NOREPLACE)`.

Each command runs in its own process group with a 600-second timeout (override `WASI_LIBC_COMMAND_TIMEOUT_SECONDS`). Scratch defaults to `${TMPDIR:-/tmp}` (override `WASI_LIBC_SCRATCH_ROOT`), confines `TMPDIR`/`TMP`/`TEMP` inside the owned scratch directory, and removes scratch after descendants stop. The output path must not already exist; the script never deletes an existing output directory.

Set `WASI_SDK_PATH` to the wasi-sdk 35.0 directory and run:

```sh
WAFFLE_PACKAGE="$PWD/packages/waffle" # or "$PWD/node_modules/@waffle-os/runtime"
build=$(mktemp -d "$PWD/waffle-sysroots.XXXXXX")
PATCHED_SYSROOT="$build/plain"
THREADS_SYSROOT="$build/threads"
CPP_SYSROOT="$build/cpp"
bash "$WAFFLE_PACKAGE/scripts/build-wasi-libc.sh" "$PATCHED_SYSROOT"
# The threads sysroot (lib/wasm32-wasip1-threads, same output list):
bash "$WAFFLE_PACKAGE/scripts/build-wasi-libc.sh" --target wasm32-wasip1-threads "$THREADS_SYSROOT"
# C and C++ together, with both exception variants:
bash "$WAFFLE_PACKAGE/scripts/build-wasi-libc.sh" --cpp "$CPP_SYSROOT"
# Stock-WASI link (no process imports):
"$WASI_SDK_PATH/bin/clang" --target=wasm32-wasip1 \
  --sysroot="$PATCHED_SYSROOT" guest.c -o guest.wasm
# Waffle Preview 1 command link (shared libc profile):
"$WASI_SDK_PATH/bin/clang" --target=wasm32-wasip1 \
  --sysroot="$PATCHED_SYSROOT" guest.c \
  "$PATCHED_SYSROOT/lib/wasm32-wasip1/waffle-process.o" -o command.wasm
```

A program with signal handlers needs [one more flag](guides/run-a-wasi-program.md#compile-a-guest),
`-Xclang -disable-red-zone`.

To build with a local library, put each built sysroot under its target name in one directory and
set `WAFFLE_DEV_SYSROOT` to it. Both `wasm32-wasip1` and `wasm32-wasip1-threads` are required.
Local receipts identify each tree.

A `main(int argc, char *argv[])` defined in a static archive is linked, as on Linux. A long double
conversion (`%Lf` and the rest) in the default `printf` or `scanf` family writes a message naming
`-lc-printscan-long-double` to stderr and aborts, instead of printing nothing.

`fopen`, `fdopen`, `stdin` and `stdout` have buffers of 4,096 bytes, as on Linux. `BUFSIZ` is still 1,024.
A full buffer goes out by itself, so several programs can write to one pipe without cutting each other's
pieces. Only a single call that brings more than a buffer writes more at once. `stdout` is line buffered on
a terminal and fully buffered elsewhere, from its first line on.

`fflush` moves a file back to where the program stopped reading. On a pipe, a socket or a terminal it
returns 0 and keeps the input that was read ahead. `fclose` and `freopen` drop it.
If you call `ungetc` before reading the first byte of a file, `fflush` fails with `EINVAL`
and discards the pushed byte. The next `getc` reads the first byte of the file. On a pipe,
the pushed byte stays in the stream.

Stderr is unbuffered. `setvbuf(stderr, NULL, _IOLBF, size)` gives it a line buffer and `_IOFBF` a full one,
as in glibc, when the call comes before any output. Each write to the descriptor then carries a whole
line or a full buffer. With `_IOFBF`, a failed `assert` loses its message, because `abort` writes out no
buffers.

Pass `{ profile: true }` to the build helpers and `{ profile: "shared" }` to the linked verifier.
C and Rust final links select `waffle-process.o` once. Rust disables self-contained libc.
For Clang links, `tools/waffle-process.cfg` places the object before Rust's explicit libc archive.
`tools/linked-artifacts.ts` checks the retained imports of cold and cached fixtures.

## Regression gate

The kernel's tests run C programs that are built with this library, and compare what they
print with Linux. In `packages/waffle`, run `bun tests/kernel/run.ts c-programs browsers new`.
The C fixtures for signals and pthreads in `packages/waffle/tests/` have no runner on the new
kernel yet. Compare
[guest imports](host-abi.md#libc-profile-imports) when rebuilding a program
against a different sysroot. See [program staging](contributor/program-builds.md)
for the checks on optimized output.
