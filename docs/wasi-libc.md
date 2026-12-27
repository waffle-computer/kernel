# Build C programs with Waffle libc

Use the sysroot that matches your runtime and target. This checkout pins
[Waffle libc 0.4.34](https://github.com/waffle-computer/wasi-libc/tree/4a1268711447eee4ab1a4bf2f9ce8bb04fa2f342)
with WASI SDK 35.0 in `packages/waffle/scripts/wasi-libc.json`.

| Target or link choice                   | What it enables                                                                                                                                                                                                                           |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wasm32-wasip1`                         | Single-threaded Preview 1 commands                                                                                                                                                                                                        |
| `wasm32-wasip1-threads` with `-pthread` | Shared linear memory, pthreads and the libc profile                                                                                                                                                                                       |
| `waffle-process.o`                      | Kernel working directory, [file modes](permissions.md), descriptor inheritance, jobs, terminals, signals and timers                                                                                                                       |
| `waffle-main-envp.o`                    | Add at the final command link only for a three-argument `main(argc, argv, envp)`                                                                                                                                                          |
| `waffle-locks.o`                        | Advisory byte-range locks                                                                                                                                                                                                                 |
| `waffle-sockets.o`                      | TCP, UDP and [Unix sockets](unix-sockets.md) with descriptor passing                                                                                                                                                                      |
| `waffle-idle-sleep.o`                   | Lets a shell, or another program that calls `fork`, give up its Worker and memory while it waits for terminal input. Link it with `idleSleep: true` and the continuation fork profile on `wasm32-wasip1`; the default link leaves it out. |
| `libwasi-emulated-mman.a`               | Mapping operations including bounded [shared files](vfs.md#shared-memory-files)                                                                                                                                                           |

Start with [build and link](#build-and-link). See [process calls](#process-calls)
for search paths, waits and descriptor flags.

## Inherited descriptors

Waffle preserves child binding numbers exactly. Before worker instantiation it reserves every incoming target, then places each filesystem preopen in the lowest free descriptor starting at 3. Root is fd 3 normally, fd 4 with an inherited fd 3, and fd 10 with inherited fds 3 through 9. A sparse target such as 1,000,000 does not move root above that target. Multiple preopens fill the remaining lowest gaps in declaration order.

`fd_prestat_get` reports only actual preopens. Open inherited descriptors return `BADF`, not a fabricated preopen or `NOTSUP`. Rights and filesystem ownership remain attached to the moved preopen. Binding placement and installation finish before WebAssembly instantiation, including its start section. Direct `Wasi` callers that install inherited descriptors supply the same targets through `reservedFds` before calling `descriptors.inherit`.

A program with `waffle-process.o` sends both absolute and relative paths through `AT_FDCWD` and keeps no
list of preopens. Closing or reusing the preopen number leaves the working directory and root grant
intact. Dropping rights on the preopen narrows the shared grant for all threads.
A plain link uses libc’s preopen table. Libc updates that table on close, duplication over a preopen
and renumber. Raw Preview 1 descriptor changes bypass these updates.

## Why libc must be rebuilt

Unchanged wasi-libc stops preopen discovery at the first `BADF` from `fd_prestat_get`. An inherited fd 3 therefore prevents it from discovering root at fd 4. Waffle cannot fix a precompiled third-party scanner without lying about descriptors or translating guest fd numbers. Ordinary unmodified binaries still work when their preopens precede every non-preopen; fd-3 inheritance requires rebuilding the guest scanner.

## Choose a fork profile

Choose one profile at compile time. Only continuation fork supports pthreads.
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
it both return `ENOSYS`. The [libc README](https://github.com/waffle-computer/wasi-libc/tree/4a1268711447eee4ab1a4bf2f9ce8bb04fa2f342#readme)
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
- For the constrained [fork-to-exec path](host-abi.md#fork-phase-1), define
  `_WAFFLE_FORK_PROFILE`, enable `-mllvm -wasm-enable-sjlj` and link
  `waffle-fork.o` alongside `waffle-process.o`. The child can exec or exit
  under the restrictions of that profile. Use `forkProfile: true` in the
  build configuration and `forkProfile: "required"` in the linked verifier.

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

`execvp` searches the caller's `PATH` in libc and calls `execve` for each candidate.

A runtime that needs all three standard streams before `main` can link `waffle-process.o` and call
`__waffle_fill_stdio(fd)` from `<unistd.h>` for descriptors 0, 1 and 2. Each call leaves an existing
stream alone or installs a read-write null handle in the vacant slot. The call needs no filesystem
preopen. It returns zero on success or -1 with `errno` set on failure. A reserved slot gives
`EBUSY` and any other descriptor number gives `EINVAL`. Standard startup leaves vacant slots alone.

`getpid` and `getppid` return the logical PIDs from `runtime_proc.process_id` and `parent_process_id`, not the execution handle. `getpgrp`, `getpgid`, `setpgid`, `setsid` and `getsid` call the matching `runtime_proc` imports (see [Process groups and sessions](host-abi.md#process-groups-and-sessions)). `kill` routes positive PIDs to `probe_process` (signal 0) or `runtime_proc.kill`, routes `pid == 0` and `pid < -1` (plus `killpg`) to `runtime_proc.kill_group`, returns `ESRCH` for `INT_MIN`, and returns `ENOSYS` for broadcast `kill(-1, sig)`. A fatal or deliverable handled signal reaching the caller through a single-process or group kill takes effect before `kill`/`killpg` returns (fatal signals unwind via `RP_SIGNAL_CHECK_FATAL`, and handled signals run through libc's `__waffle_signal_dispatch`). `<sys/wait.h>` includes `<signal.h>` under the standard POSIX/XOPEN/GNU/BSD feature-test guard without requiring `_WASI_EMULATED_SIGNAL`, while keeping `waitid` guarded.

`wait`, `waitpid` (including `pid > 0`, `-1`, `0`, `<-1`, and `INT_MIN -> ECHILD`), and `waitid` (`P_ALL`, `P_PID`, `P_PGID`, `WNOHANG`, `WEXITED`, `WSTOPPED`/`WUNTRACED`, `WCONTINUED`, `WNOWAIT`) call `runtime_proc.waitid`. GNU and BSD builds also expose `wait3` and `wait4`. With the Rust core they report the CPU time of the child and the children it waited for. With the TypeScript core they report zero for that time. `waitpid` and `wait` report statuses in Linux layout, so `WIFEXITED`, `WEXITSTATUS`, `WIFSIGNALED`, `WTERMSIG`, `WIFSTOPPED`, `WSTOPSIG` and `WIFCONTINUED` work; a child that never started reports exit status 127 (`ENOENT`) or 126 (other start failure). The status pointer may be null. With `WNOHANG`, a running matching child returns `0` (`waitpid`) or `0` with `si_pid == 0` and `si_signo == 0` (`waitid`). Blocking calls run under `RestartClass.SYS` inside `runtime_proc.waitid`: handlers with `SA_RESTART` restart automatically, while handlers without `SA_RESTART` return `EINTR` and leave the child waitable. When `SIGCHLD` is `SIG_IGN` or `SA_NOCLDWAIT` is set, exiting children auto-reap without zombies and a blocking wait returns `ECHILD` once no matching children remain. `posix_spawn` returns the error of a start that fails and leaves no child to wait for.

`POSIX_SPAWN_SETSID` and `POSIX_SPAWN_SETPGROUP` give the child a session or a process group before its file actions run. A group outside the child's session is `EPERM`, a negative one `EINVAL`, and both flags together `EPERM`, as on Linux.

`clock_gettime` reads the CPU time of the caller's own process and thread through
`CLOCK_PROCESS_CPUTIME_ID` and `CLOCK_THREAD_CPUTIME_ID`. No call can sleep on these clocks or set a
timer on them. With `-lwasi-emulated-process-clocks`, `clock`, `times` and `getrusage` tell the CPU time
of the process. With the Rust core, `times` and `getrusage(RUSAGE_CHILDREN)` also report the CPU time
of children the process waited for. The TypeScript core reports zero for children. All CPU time counts
as user time because a browser does not report system time separately.

`system` runs `/bin/sh -c` the same way as `popen`. Without `waffle-process.o` it fails with `ENOSYS`, and `system(NULL)` returns 0.

`<sys/inotify.h>` declares `inotify_init`, `inotify_init1`, `inotify_add_watch` and `inotify_rm_watch`. A program that calls none of them imports nothing for them.

`isatty` asks for the settings of the terminal, so it returns 0 with `EIO` after a hang-up. Without `waffle-process.o` it looks at the file type.

`popen` and `pclose` are musl's. `popen` runs `/bin/sh -c` through `posix_spawn`, and `pclose` returns
the child's wait status. Without `waffle-process.o` both fail with `ENOSYS`.

`sem_open`, `sem_close` and `sem_unlink` give named semaphores between processes. The semaphore is the
file `/dev/shm/sem.NAME`, as in glibc, and the kernel counts on it (see
[named semaphores](host-abi.md#named-semaphores)), because two processes share no memory to wait on.
Opening a semaphore again returns the same address until its last `sem_close`. A process can hold 4,096
(`SEM_NSEMS_MAX`). Without `waffle-process.o`, `sem_open` fails with `ENOSYS`.

`pipe2` accepts `O_CLOEXEC` and `O_NONBLOCK`, alone or together. Any other flag returns `EINVAL` before a pipe is created, including `O_DIRECT` and `O_EXCL`, which Linux uses for packet and notification pipes. `dup2(fd, fd)` checks `fd` and changes nothing, so close-on-exec stays as it was. `dup` and `dup2` clear close-on-exec on the new descriptor, and `dup3` sets it when asked. `fcntl(F_DUPFD)` returns `EMFILE` when no descriptor at or above the minimum is free.

The `waffle-v0.4.16` sysroot sets `FD_CLOEXEC` with a separate `runtime_proc.fd_cloexec` call after opening the file. A sibling can spawn between the calls. Updating the runtime alone cannot change that sequence in an existing binary.

Rebuild with [Waffle libc 0.4.17](https://github.com/waffle-computer/wasi-libc/pull/30) to pass `O_CLOEXEC` at open time. `waffle-process.o` supplies the open hook. The public C value stays `0x20000000`. The hook sets the `0x40` flag in `runtime_fs.path_open_mode`, including for read-only opens. The runtime installs the descriptor and its flag together, so a sibling that spawns sees either no descriptor or a marked one.

## Signals

On wasm32, `SIG_DFL`, `SIG_IGN` and `SIG_ERR` have the handler values 0, 0xfffffffe and
0xffffffff. Language bindings can use these constants directly. A real handler can occupy
function table slot 1. Rebuild commands that referenced the old `__SIG_IGN` or `__SIG_ERR` symbols.

The patched `libc.a` provides `sigaction`, `signal`, `sigprocmask`, `pthread_sigmask`, `sigpending`, `raise`, `sigqueue`, `sigsuspend`, `sigtimedwait`, `sigwaitinfo`, `sigwait`, `pause`, `abort`, the `sigset_t` helpers (`sigemptyset`, `sigfillset`, `sigaddset`, `sigdelset`, `sigismember`), `psignal` and `strsignal`, and on the threads target `pthread_kill` and `pthread_cancel`. `<signal.h>` declares `sigsuspend` and the other signal calls without `_WASI_EMULATED_SIGNAL`, `<unistd.h>` declares `pause`, and `sigset_t` has musl's 128-byte layout. There is one implementation: wasi-libc's emulation of `signal` and `raise` is gone.

`SIGRTMIN` is 35 and `SIGRTMAX` is 64, as in musl. Signals 32 to 34 belong to libc's thread code (`SIGCANCEL` is 34): `sigaddset`, `sigdelset`, `sigaction`, `raise` and `pthread_kill` refuse them with `EINVAL`, `sigfillset` leaves them out, and libc clears them from every application signal set it passes to the kernel or returns. glibc's `SIGRTMIN` is 34, so print `SIGRTMIN` rather than compare it with a Linux value. `syscall` is declared for `_GNU_SOURCE` and `_BSD_SOURCE` and fails every number with `ENOSYS`; `<sys/syscall.h>` defines no `SYS_*` numbers.

- The kernel keeps each signal's disposition, pending delivery and blocked bit (see [the host ABI](host-abi.md#signal-mask)), while `waffle-signal.c` keeps the linearizable `actions[]` table protected by `sigaction_lock` and host critical-section deferral (`RP_SIGNAL_CRITICAL_ENTER`/`EXIT`). Linking `sigaction()` or `signal()` pulls `waffle-signal-dispatch.o`, which exports `__waffle_signal_dispatch() -> i32`; stock WASI, `raise()`-only, and `abort()`-only binaries never pull that export or `runtime_proc.claim_signal`.
- The host invokes `__waffle_signal_dispatch()` at [five delivery points](host-abi.md#host-driven-signal-dispatch-and-syscall-restart), including the final check as a system call returns. If libc defers an attempt while updating preopens, the local working directory, thread state or the default allocator, it retries after the outermost unlock. A signal arriving after the check may wait until the next delivery point. A threaded continuation `fork` in a handler returns `ENOSYS` before prepare callbacks run.
- `SA_RESTART` handlers restart `SYS`-class blocking calls (`read`, `write`, `flock`, `F_SETLKW`, `accept4`, `recv`, `send`, `tty_ioctl`, `wait_job`), while `poll_oneoff`, `connect`, and timed sockets return `EINTR`.
- Handlers run with `sa_mask` and, unless `SA_NODEFER`, the signal itself blocked, after `sigaction_lock` and `criticalDepth` are released so `longjmp`/`siglongjmp` unwinds cleanly. `SA_RESETHAND` restores the default under `sigaction_lock` (preserving `SA_NOCLDSTOP`/`SA_NOCLDWAIT` on `SIGCHLD`) before calling the handler. `SA_SIGINFO` handlers receive `si_signo`, `si_code` (`SI_USER`, `CLD_*` for `SIGCHLD`, `SI_QUEUE` with the sender's `si_pid`, `si_uid` and `si_value` for `sigqueue`, `SI_TKILL` with the sender's `si_pid` and `si_uid` for `pthread_kill`, or `SI_TIMER` with `si_timerid`, `si_overrun`, and `si_value.sival_int` for POSIX timers), with no `ucontext`. `sigtimedwait` and `sigwaitinfo` report the same fields.
- Each thread has its own mask, and the main thread's mask is the process mask. A spawned thread starts with the mask of the thread that called `pthread_create`, and its `pthread_sigmask` changes only its own mask. `pthread_create` blocks nothing around `thread-spawn`, so the new thread starts with its creator's application mask. A thread of an own-memory member keeps the member's fixed mask instead. `pthread_kill` sends to one thread, which takes the signal at its next delivery point unless its mask blocks it (see [Signal mask](host-abi.md#signal-mask)).
- `ppoll` and `pselect` wait under their signal mask, which the kernel swaps in and out as one step with
  the wait (see [masked poll](host-abi.md#masked-poll)). A signal that only the temporary mask allows ends the wait
  with `EINTR`, unless a descriptor is already ready. Without `waffle-process.o` the mask is ignored.
- On the threads target, a handler that runs while `sem_wait` or `sem_timedwait` waits ends the wait with `EINTR`, as on Linux: always for `sem_timedwait`, and for `sem_wait` unless the action has `SA_RESTART`. The first handler decides, and the ended wait takes no unit. Mutexes, condition variables, read-write locks, barriers and `pthread_join` go on waiting.
- `SIGKILL` and `SIGSTOP` reject a new action with `EINVAL`, and masking them does nothing. Querying their action reports the default. `SIGTSTP`, `SIGTTIN`, `SIGTTOU` and `SIGCONT` route their disposition, mask and delivery through the kernel so job control (`^Z`, background TTY reads/writes, `waitpid(..., WUNTRACED | WCONTINUED)`) works end to end.

`abort()` ends a Waffle command with `SIGABRT`. `abort.c` calls a weak `__waffle_abort` hook defined in `waffle-abort.o` (kept separate from `waffle-signal.o` and `waffle-signal-dispatch.o` so linking `waffle-process.o` or `waffle-fork.o` without `sigaction()` emits no `__waffle_signal_dispatch` export or `claim_signal` import). The hook raises `SIGABRT`, which runs an installed handler only when `SIGABRT` is deliverable (not blocked or ignored), then calls `runtime_proc.signal(SIGABRT, RP_SIGNAL_ABORT)` (see [the host ABI](host-abi.md#signal-mask)), which ends the process by `SIGABRT` whatever the handler, disposition or mask, as Linux guarantees. `abort()` never blocks signals or writes the `actions[]` table, so it cannot race another thread's `sigaction`. A program linked without `waffle-process.o`, `waffle-fork.o`, or signal calls leaves the hook unresolved: its `abort()` stays a trap and it imports nothing from `runtime_proc`. In Phase 1 fork child mode, every terminal-capable `runtime_proc.signal` and `runtime_proc.signal_mask` call checks for a `+1` fork landing, and `write`/`writev`/`send`/`sendmsg` check `__waffle_fork_check_pipe_landing(EPIPE)` (before freeing multi-iovec buffers) via `runtime_proc.signal(0, 4)` to invoke `__waffle_fork_longjmp()`; both pipe and socket `SIGPIPE` (including buffered `sendmsg`) latch the landing and unwind cleanly.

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
  the hard limit cannot be raised. `sysconf(_SC_OPEN_MAX)` reads the `RLIMIT_NOFILE` soft limit. All
  of them need `waffle-process.o`.
- `<malloc.h>` declares `memalign`, as does `<stdlib.h>` under `_GNU_SOURCE` or `_BSD_SOURCE`.
- `getpriority(PRIO_PROCESS, 0)` returns the caller's fixed nice value of zero.
  With `waffle-process.o` the caller can also pass its own PID or thread ID.
  `setpriority` accepts zero for the caller. A negative nice value fails with `EACCES`
  and a positive one with `EPERM`. Both calls reject `PRIO_PGRP` and `PRIO_USER` with `ENOTSUP`.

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
