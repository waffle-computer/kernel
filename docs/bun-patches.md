# Waffle source provenance

Waffle owns the reusable browser runtime extracted from bun-wasm. This ledger records copied or adapted implementation that ships in this repository; Bun engine, guest and application adapter provenance remains in bun-wasm. The low-level socket adapter is now Waffle-owned.

The Waffle runtime uses the MIT licence. Each program package lists the licences of its own sources and the upstream program it builds. The release records the licences of all shipped files, including linked libraries. Waffle runs GPL programs such as `@waffle-os/git-wasi` (Git, GPL-2.0-only) and `@waffle-os/diffutils` (GNU diffutils, GPL-3.0-or-later) as separate processes. The runtime never imports their source.

| Source                                                                                                                                                   | Class                 | Revision and local change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools/wayland-sdk/build-include/sys/epoll.h` | Adaptation | [Private epoll declarations](#private-epoll-declarations) for client builds. |
| `tools/wayland-sdk/` XKB recipe, pkg-config files and keyboard test | Original adapter | [Static keyboard library](#static-keyboard-library) for both WASI targets. |
| `tools/wayland-sdk/` scanner recipe, listener ABI and tests | Original adapter | Builds the pinned clients and exercises callbacks with a test peer. |
| `tools/rust-sdk/{std,library}.patch` | Adaptation | [Rust Unix standard library](#rust-unix-standard-library) for Waffle commands. |
| `tools/rust-sdk/libc.patch` | Adaptation | [Rust libc bindings](#rust-libc-bindings) for the installed Waffle C ABI. |
| `tools/rust-sdk/abi/sysmacros.h` | Unchanged copy | [Device number macros](#device-number-macros) for the C reference test. |
| `tools/rust-sdk/` build scripts and probes | Original adapter | Stage a private compiler and check C and Rust on the same Workers. |
| `vfs/kernel/proc-load.ts` | Original adapter | Uses the Linux load-average equation and rounding. See [Process load](#process-load). |
| `testing/page-runner/continuity-lock-diagnostic.ts`                                                                                                      | Original adapter      | Waffle page-only Web Locks diagnostic. No upstream implementation copied. See [Page continuity lock observation](#page-continuity-lock-observation).                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `testing/page-runner/{inspector-plist,inspector-stream,safari-observer,inspector-endpoint,inspector-endpoint-receipt,browser-observation,host-drive}.ts` | Original adapter      | Original owned-page diagnostic codec and protocol-reference adapters. See [Native page observation sources](#native-page-observation-sources).                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `testing/page-runner/{console-observation,safari-console,playwright-observer}.ts`                                                                        | Original adapter      | Original ordinary-page console verdict and browser event adapters. See [Ordinary page console observation](#ordinary-page-console-observation).                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `core/`, `proc/`, `interrupt/`                                                                                                                           | Original adapter      | Browser/WASI runtime services developed in bun-wasm through the frozen extraction revision. The current tree is TypeScript source; `dist/` is generated during `prepare` and is never tracked.                                                                                                                                                                                                                                                                                                                                                                                    |
| `vfs/`                                                                                                                                                   | Original adapter      | VFS engine, drivers, worker transport, and WASI adapter are original Waffle code. No upstream implementation copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `proc/pipes.ts`                                                                                                                                          | Original adapter      | Waffle at `1722b65e81b1b37d3931d9fc1e078ee33d8b4b8d`; counted slot incarnations, append writer reuse and fenced relay-reader recovery. No external upstream implementation copied. See [Pipe slot lifetimes](#pipe-slot-lifetimes).                                                                                                                                                                                                                                                                                                                                               |
| `browser/net/`                                                                                                                                           | Original adapter      | Generic ring, HTTP framing, fetch and host transport, including the runtime-scoped loopback namespace and per-helper socket ownership. Fetch and listener policy are injected by the consumer; Bun install/cache policy is not part of Waffle.                                                                                                                                                                                                                                                                                                                                    |
| `browser/process-broker.ts`, `browser/worker.ts`                                                                                                         | Original adapter      | Generic process admission, typed startup outcomes, descriptor transport, worker bootstrap and lifecycle fences. Guest engines and native slots remain application-owned.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `browser/preview1-{network-types,network,socket}.ts`, socket sections of `core/{wasi,descriptors}.ts`                                                    | Original adapter      | Launch-only Preview 1 sockets built on Waffle's N1 connector at `ad4afb4eb2a374a841dbfbcf7136e4c8399e63e6`. No upstream implementation copied. See [Preview 1 launch socket adapter](#preview-1-launch-socket-adapter).                                                                                                                                                                                                                                                                                                                                                           |
| `group/`, memory-group sections of `browser/{process-broker,worker}.ts`, `proc/abi.ts`, `link/{group,metadata,plan}.ts`                                  | Original adapter      | Memory groups, written for Engines J1 on Waffle `63ddc5d`, 2026-10-29: page-side group owner, cumulative member-page limits, fresh-growth clearing, member and group pins, `runtime_shm` imports, FUTEX watches and PIE member images. No upstream source copied. See [Memory group sources](#memory-group-sources).                                                                                                                                                                                                                                                              |
| `tests/fixtures/memory-group-member.c`                                                                                                                   | Adaptation            | The Engines shared-memory design prototype `member.c` (original Engines code, 2026-10-29, not published elsewhere). Its statics, data relocation, function-pointer table, stack probe, heap churn and atomics are kept; its heap now grows through `runtime_shm.group_grow` and a page-driven command loop, including group-pin conversion, replaces the Node host script.                                                                                                                                                                                                        |
| `proc/worker-broker.ts`, `proc/filesystem-codec.ts`, `browser/process-broker.ts`                                                                         | Original adapter      | Queued PID/directory ownership, acquired directory/slot/PID lifetimes, metadata-independent token discard and retained rejection fences, based on Waffle `15ba700`.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Inode permission query and enforcement                                                                                                                   | Original adapter      | The VFS permission implementation and WASI query are original Waffle code. No upstream source copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `core/memory-views.ts`                                                                                                                                   | Original adapter      | Resizable-memory view helpers with exported TypeScript types; emitted JavaScript retains the runtime ABI's exact view identity.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `waffle-computer/wasi-libc` (`waffle` branch, `preopen-scan`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                               | Adaptation            | The `__wasilibc_populate_preopens` scan is adapted from wasi-libc `libc-bottom-half/sources/preopens.c` at revision `2e6fb9d8ee0c` (the wasi-sdk 34 source). When `fd_prestat_get` returns `BADF`, the change probes `fd_fdstat_get` so open inherited descriptors are skipped while the first truly empty descriptor still ends the scan.                                                                                                                                                                                                                                         |
| `waffle-computer/wasi-libc` cwd routing | Adaptation | `libc-bottom-half/sources/{posix,at_fdcwd,chdir,getcwd,preopens}.c` at upstream `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13`. The profile selects kernel-relative calls or preopen resolution once per image. |
| `waffle-computer/wasi-libc` (`waffle` branch, `process-descriptors`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/fcntl/fcntl.c,cloudlibc/src/libc/fcntl/openat.c,headers/public/__header_fcntl.h}` and its vendored musl `libc-top-half/{CMakeLists.txt,musl/include/unistd.h,musl/include/signal.h,musl/include/sys/wait.h}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), and adds original Waffle units `sources/waffle-process.c`, `sources/__waffle_process_default.c`, `headers/private/wasi/waffle_process.h` and `headers/private/wasi/waffle_open.h`. Gives opted-in Preview 1 commands `__waffle_fill_stdio`, `pipe`, `dup2`, close-on-exec, `wait`, `waitpid`, `waitid`, and `posix_spawn` startup receipts (`observeStart`/`release_start_status`) over `runtime_proc` while stock-WASI guests keep upstream behaviour. See [WASI Preview 1 process surface](#wasi-preview-1-process-surface). |
| `waffle-computer/wasi-libc` (`waffle` branch, `signals`): `<signal.h>`, `<unistd.h>`, `bits/signal.h`, `__typedef_sigset_t.h`, `src/include/signal.h`, `locale_impl.h`, `psignal.c`, `sigaddset.c`, `sigdelset.c`, `sigfillset.c`, libc CMake lists | Adaptation | Adapts wasi-libc `libc-top-half/musl/{include/{signal.h,unistd.h},arch/wasm32/bits/signal.h,src/include/signal.h,src/internal/locale_impl.h,src/signal/{psignal,sigaddset,sigdelset,sigfillset}.c}`, `libc-bottom-half/headers/public/__typedef_sigset_t.h` and the `libc-bottom-half`, `libc-bottom-half/signal` and `libc-top-half` CMake lists at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0). Defines `SIG_IGN` and `SIG_ERR` as constant handler values in `<signal.h>`. Declares the POSIX signal calls (including `sigsuspend` and `pause`) without `_WASI_EMULATED_SIGNAL`, uses musl's `sigset_t`, and builds musl's signal sources into `libc.a`, with the set helpers reserving only signals 32 and 33. See [POSIX signals in the shared libc](#posix-signals-in-the-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `signals`): `libc-bottom-half/sources/abort.c`, `cloudlibc/src/libc/{unistd/write.c,sys/uio/writev.c}` | Adaptation | wasi-libc `sources/abort.c` at `2e6fb9d8ee0c`, which only traps, now first calls a weak `__waffle_abort` hook (the original `waffle-abort.c` adapter below); `write`/`writev` invoke weak `__waffle_fork_check_pipe_landing(EPIPE)` on broken-pipe writes in Phase 1 fork child mode. Host imports own all signal handler dispatch; `read`/`readv`/`ioctl` keep upstream behaviour with zero C-side dispatch hooks. See [POSIX signals in the shared libc](#posix-signals-in-the-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `signals`): `libc-bottom-half/sources/{waffle-abort.c,waffle-signal-ops.c,waffle-signal-dispatch.c,waffle-signal.c}`, `libc-bottom-half/headers/private/wasi/waffle_signal_modes.h`, `libc-bottom-half/signal/empty.c`, `libc-bottom-half/sources/waffle-fs-hooks.c` | Original adapter | Split archive members over `runtime_proc.{signal,signal_mask,signal_pending,claim_signal,sigsuspend}`: `waffle-abort.c` (`__waffle_abort`: `RAISE` then `ABORT`), the shared `RP_SIGNAL_*` mode header, `waffle-signal-ops.c` (`pthread_sigmask`, `sigpending`, `raise`, `sigsuspend`, `pause`), `waffle-signal-dispatch.c` (exported `__waffle_signal_dispatch() -> i32` pulled only when `sigaction`/`signal` is linked), and `waffle-signal.c` (linearizable `sigaction` table under `sigaction_lock` + critical-section guards, `claim_signal` prelude, `SA_RESETHAND`/`SA_SIGINFO`/`SA_RESTART`/`SA_NOCLD*`, deferred socket buffer cleanup hooks), plus the empty `libwasi-emulated-signal.a` and command-startup abort anchor. No upstream implementation copied. See [POSIX signals in the shared libc](#posix-signals-in-the-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-wiring`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/fcntl/{fcntl.c,openat.c}}` and its vendored musl `libc-top-half/{CMakeLists.txt,musl/include/{grp.h,time.h,unistd.h},musl/src/misc/syslog.c,musl/src/time/__tz.c}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), and adds original Waffle units `sources/waffle_group.c`, `sources/waffle_chown.c`, `sources/flock.c`, `sources/__waffle_locks_default.c`, `sources/waffle-locks.c` and `headers/private/wasi/waffle_locks.h`. Accepts Linux's access mode 0 as read, routes `fcntl` record locks and `flock` to Waffle's kernel through the opt-in `waffle-locks.o`, and gives Preview 1 programs `paths.h`, `syslog.h`, `tzset`, a minimal `grp.h` lookup stub, and `chown`-family declarations that fail with `ENOSYS`. See [WASI Preview 1 POSIX wiring](#wasi-preview-1-posix-wiring). |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-modes`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half` stat, access (`faccessat.c`), open, mkdir and command-startup sources and musl `include/{stdlib.h,sys/stat.h,unistd.h}` and `src/temp/{__randname,mkdtemp,mkostemps,mktemp}.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), compiles musl's unmodified `src/temp` sources and installs its unmodified `pwd.h`, and adds original Waffle units for the profile hooks, umask, chmod and the virtual principal. See [Shared libc file modes](#shared-libc-file-modes). |
| `waffle-computer/wasi-libc` (`waffle` branch, `kernel-cwd`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{sources/waffle-fs-hooks.c,headers/private/wasi/waffle_posix.h,sources/{chdir.c,getcwd.c,posix.c}}` and musl `libc-top-half/musl/include/unistd.h` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0). Exposes `fchdir`, routes `chdir`, `fchdir`, `getcwd`, and `posix.c` relative lookups (when a `/` preopen is present) through `AT_FDCWD` to Waffle's inode-pinned kernel working directory via weak `runtime_fs` profile hooks, keeps public `__wasilibc_find_relpath(_alloc)` returning real preopen descriptors (`>= 0`), and preserves scoped-preopen and stock Preview 1 fallbacks. See [Kernel working directory in shared libc](#kernel-working-directory-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `process-groups`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts musl `include/{signal.h,unistd.h}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) to declare `killpg`, `getpgrp`, `getpgid`, `setpgid`, `setsid` and `getsid`, and extends original Waffle unit `libc-bottom-half/sources/waffle-process.c` with group `kill`, `killpg`, and process-group/session wrappers over `runtime_proc`. See [Shared libc process groups](#shared-libc-process-groups). |
| `waffle-computer/wasi-libc` (`waffle` branch, `tty`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/{fcntl/openat.c,sys/ioctl/ioctl.c},headers/public/{__header_fcntl.h,__header_sys_ioctl.h}}` and vendored musl `libc-top-half/{CMakeLists.txt,musl/include/{pty.h,stdlib.h,unistd.h}}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), builds unmodified musl `src/termios` and `ctermid.c` units, installs unmodified musl `termios.h`, `sys/termios.h` and `bits/termios.h`, and adds original Waffle units `sources/waffle-tty.c`, `sources/waffle-tty-hooks.c` and `headers/private/wasi/waffle_tty.h`. See [Shared libc TTY and PTY support](#shared-libc-tty-and-pty-support). |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-spawn-exec`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc and vendored musl files under `libc-top-half/{CMakeLists.txt,musl/include/{spawn.h,unistd.h},musl/src/process/{fdop.h,execv.c}}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), compiles musl's `posix_spawnattr_*`, `posix_spawn_file_actions_*`, `execl`, `execle`, `execlp` and `execv` sources plus an original `posix_spawn_file_actions_addclosefrom.c` into `libc.a`, and links the original Waffle source `libc-bottom-half/sources/waffle-process.c` into `waffle-process.o` for `posix_spawn`, `posix_spawnp`, `__waffle_spawnp_with_path`, `execve` and `execvp` over `runtime_proc`. See [POSIX spawn and exec in shared libc](#posix-spawn-and-exec-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `fork-profile`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/stdlib/_Exit.c}` and vendored musl `libc-top-half/musl/include/unistd.h` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), extends original Waffle `sources/waffle-process.c` (`execve`, child-mode `kill`), and adds original Waffle units `headers/private/wasi/waffle_fork.h` and `sources/waffle-fork.c` (`waffle-fork.o`). Provides the opt-in `-D_WAFFLE_FORK_PROFILE` `fork()` macro and Phase 1 child-mode landing over `runtime_proc.{fork_begin,fork_exit,fork_restore}` without adding imports to non-fork builds. See [Opt-in fork profile in shared libc](#opt-in-fork-profile-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `sockets`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,headers/public/{__header_sys_socket.h,__struct_sockaddr_storage.h,__struct_sockaddr_un.h},cloudlibc/src/libc/sys/socket/{getsockopt,recv,send,shutdown}.c,sources/accept-wasip1.c}` and vendored musl `libc-top-half/musl/include/sys/socket.h` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), and adds original Waffle units `sources/__waffle_sockets_default.c` and `sources/waffle-sockets.c` (`waffle-sockets.o`, compiled with `-ffunction-sections`). Exposes POSIX socket declarations, 108-byte `sockaddr_un.sun_path`, 128-byte `sockaddr_storage`, and opt-in `runtime_net.*` wrappers while stock links keep weak defaults and zero `runtime_net` imports. See [POSIX sockets in shared libc](#posix-sockets-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-net-timers`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/{time/clock_nanosleep.c,unistd/sleep.c}}` and vendored musl `libc-top-half/{CMakeLists.txt,musl/include/{netdb.h,signal.h,sys/time.h,time.h,unistd.h}}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), builds unmodified musl `src/network/{gai_strerror,hstrerror}.c`, and adds original Waffle units `sources/waffle-timers.c` and `sources/waffle_netdb_stubs.c` (plus `SI_TIMER` metadata in `waffle-signal.c` and weak `__waffle_clock_nanosleep_hook` in `waffle-process.c`). Exposes `<netdb.h>`, `EAI_SYSTEM`/`NO_RECOVERY` resolver stubs, real `alarm`/`getitimer`/`setitimer`/`timer_*` over `runtime_proc`, and opt-in interruptible `clock_nanosleep`/`nanosleep`/`sleep`/`usleep` while stock WASI links keep zero `runtime_proc` imports. See [POSIX resolver and timer stubs in shared libc](#posix-resolver-and-timer-stubs-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.5`: UDP sockets and the musl resolver in `waffle-sockets.o`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts musl 1.2.6 `libc-top-half/musl/src/network/{freeaddrinfo,getnameinfo,lookup_ipliteral,lookup_name,res_msend}.c`, `musl/include/netdb.h`, `musl/src/include/errno.h`, wasi-libc `libc-bottom-half/headers/public/__header_sys_socket.h` and both `CMakeLists.txt` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13`, compiles 29 unmodified-or-ported musl resolver sources into a relocatable `waffle-sockets.o`, and adds original `sources/waffle_h_errno.c` and `musl/src/include/netdb.h`. CPython (`packages/python`) is the first program package that links it. See [UDP sockets and the musl resolver in waffle-sockets.o](#udp-sockets-and-the-musl-resolver-in-waffle-socketso). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.8`: spawn scheduler flags and the `pthread_atfork` walk; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts musl `libc-top-half/musl/include/spawn.h`, `musl/src/process/posix_spawnattr_setflags.c` and `musl/src/thread/wasi-threads/pthread_atfork.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), and changes original Waffle `sources/waffle-process.c`. `<spawn.h>` defines the scheduler flags only with their calls, which it hides, and the `pthread_atfork` passes walk a fork-local cursor. See [Spawn scheduler flags and the pthread_atfork walk](#spawn-scheduler-flags-and-the-pthread_atfork-walk). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.8`: continuation `fork()` in `waffle-continuation-fork.o`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/CMakeLists.txt`, `libc-top-half/CMakeLists.txt` and musl `musl/include/unistd.h`, `musl/src/internal/libc.h` and `musl/src/thread/wasi-threads/pthread_atfork.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), and adds original Waffle `sources/waffle-continuation-fork.c`. Builds `pthread_atfork` into `libc.a` and installs the opt-in continuation `fork()` object. See [Continuation fork in shared libc](#continuation-fork-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.9`: `mkfifo` and `mknod`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,sources/at_fdcwd.c,sources/posix.c}` and musl `musl/include/sys/stat.h` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), extends original Waffle `sources/waffle-fs-hooks.c` and `headers/private/wasi/waffle_posix.h`, and adds original Waffle `sources/waffle_mkfifo.c`. Creates FIFOs over `runtime_fs.path_mkfifo`, and `mknod` of type 0 or `S_IFREG` creates a regular file. See [FIFO creation in shared libc](#fifo-creation-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.8`: empty pathnames; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/sources/{chdir.c,preopens.c}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) so an empty pathname fails `ENOENT`. See [Empty pathnames in shared libc](#empty-pathnames-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.10`: `truncate` by path; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/sources/{posix.c,truncate.c}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) and extends original Waffle `sources/waffle-fs-hooks.c` and `headers/private/wasi/waffle_posix.h`. `truncate` sets the size over `runtime_fs.path_truncate` without opening the file. See [Truncate and write intent in shared libc](#truncate-and-write-intent-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, system information) | Adaptation | Adapts musl `src/conf/sysconf.c` and `src/misc/uname.c` at wasi-libc `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` to query the kernel. See [System information in shared libc](#system-information-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.10`: open write intent; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts cloudlibc `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) and extends original Waffle `headers/private/wasi/waffle_posix.h`. An open for writing tells the host through `runtime_fs.path_open_mode`, which refuses a directory with `EISDIR`. See [Truncate and write intent in shared libc](#truncate-and-write-intent-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.11`: device numbers; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts cloudlibc `libc-bottom-half/cloudlibc/src/libc/sys/stat/stat_impl.h` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) and extends original Waffle `sources/waffle-fs-hooks.c` and `headers/private/wasi/waffle_posix.h`. `stat` reports a character device's `st_rdev` from the 96-byte extended filestat. See [Device numbers in shared libc](#device-numbers-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.12`: readdir types; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts cloudlibc `libc-bottom-half/cloudlibc/src/libc/dirent/readdir.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0). `readdir` reports a socket as `DT_SOCK` and stats an entry of unknown type, so a FIFO reads `DT_FIFO`; a failed stat returns the entry as `DT_UNKNOWN` with `errno` restored. See [Readdir types in shared libc](#readdir-types-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle-v0.4.14`, vectored and positional writes) | Adaptation | Cloudlibc `sys/uio/writev.c`, `sys/uio/pwritev.c` and `unistd/pwrite.c` at `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` preserve Linux empty writes and error ordering. See [Vectored and positional writes](#vectored-and-positional-writes). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.14`: poll state; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/sources/ppoll.c` and cloudlibc `libc-bottom-half/cloudlibc/src/libc/sys/select/pselect.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) and extends original Waffle `headers/private/wasi/waffle_posix.h`. `poll` reports the Linux poll state Waffle marks on each fd event, and `select` counts a hangup or an error as Linux's `select` does. See [Poll state in shared libc](#poll-state-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.21`: emulated `mman` controls; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/mman/mman.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) to implement `msync`, `madvise`, `posix_madvise`, `mlock`, and `munlock` in `libwasi-emulated-mman.a`. See [Emulated mman controls in shared libc](#emulated-mman-controls-in-shared-libc). |
| `tools/linked-artifacts.ts`                                                                                                                | Original adapter      | Checks linked imports and profile requirements. See [WASI Preview 1 command cwd routing](#wasi-preview-1-command-cwd-routing).                                                                                                                                                                                                                                                                                                                                                    |
| `network/src/{lib,queue,native}.rs`, `network/tests/`                                                                                                    | Adaptation            | bun-wasm PR116 `crates/bunwasm-host/src/net/{tcp,mod}.rs` at `4a734933901f5ff4c403925d1589afc2a4ce2e71`; retain dual-stack bind, fallback, byte queue, graceful output drain, FIN completion and input discard; replace native threads with bounded progress turns and interruptible Unix wait-many.                                                                                                                                                                                                                                                                              |
| `network/src/{abi,module,virtual_net}.rs`, `browser/net/module.ts`                                                                                       | Original adapter      | Waffle binary ABI, virtual-only namespace, explicit loader and per-runtime module ownership. No Bun API facade copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `browser/net/network.buffer.js` (generated, ignored)                                                                                                     | Generated derivation  | Binaryen `src/wasm2js.h` and `src/tools/wasm2js.cpp` at `version_132`, npm `binaryen@132.0.0`. Generated runtime helpers, Apache-2.0. Local changes add only attribution/input header and factory export. See [Binaryen runtime helpers](#binaryen-runtime-helpers).                                                                                                                                                                                                                                                                                                              |
| `tools/licenses/`                                                                                                                                        | License copy          | Exact upstream MIT license texts for fluent-langneg 0.13.1, intl_pluralrules 7.0.2, base64-simd and vsimd 0.8.0, and blake2b_simd 1.0.5, omitted from their registry archives. Source commits and SHA-256 records accompany the texts.                                                                                                                                                                                                                                                                                                                                            |
| `packages/findutils/vendor/uutils-xargs/src/lib.rs`                                                                                                      | Adaptation            | uutils/findutils `src/xargs/mod.rs` at `505421d4e03586efeb7b9c55adf057599e192e0a`; links Waffle's `waffle-process.o` profile, original Waffle process-consumer adapter, owned EOF stdin pipe, child status mapping, empty byte-delimited items and explicit unsupported-mode checks. See [Xargs explicit-command adapter](#xargs-explicit-command-adapter).                                                                                                                                             |
| `packages/findutils/vendor/uutils-find/{Cargo.toml,wasi.patch,src/lib.rs,src/find/mod.rs,src/find/matchers/{mod,entry,printf,type_matcher}.rs}` | Adaptation            | uutils/findutils 0.11.0 `Cargo.toml`, `src/lib.rs`, `src/find/mod.rs`, `src/find/matchers/mod.rs`, `src/find/matchers/entry.rs`, `src/find/matchers/printf.rs`, and `src/find/matchers/type_matcher.rs` at `505421d4e03586efeb7b9c55adf057599e192e0a`, MIT. Find-only vendoring, shared `waffle-process.o` startup (with per-program `PWD` chdir removed from `src/bin/find.rs`), `-files0-from` error handling, WASI-only parser rejection of execution, user, group, and mount-type predicates before matching, and WASI FIFO, socket and device types from libc `stat`. See [Find WASI adaptation](#find-wasi-adaptation). |
| `packages/ripgrep/patches/ripgrep-wasi.patch`, `packages/ripgrep/scripts/`                                                                               | Adaptation            | BurntSushi/ripgrep at `6892bc2b7efe5909cbbeec8f757ed2c4c76b1d30` (MIT OR Unlicense). The WASI patch checks stdin with `fstat`, rejects mmap and subprocess flags, and supplies directory entries for the parallel walker. Only the threaded gate enables the `wasi-threads` feature. The packaged command keeps its single-thread check. Build scripts and tests are original Waffle adapters. |
| `packages/coreutils/crates/date/`                                                                                                                        | Original adapter      | Calls unchanged uutils/coreutils `src/uu/date` and `src/uucore` at `07763857f6b9a547742a994b58aef0ccd036198b`. Isolated entry, shared `waffle-process.o` startup, and rejection of clock setting before upstream execution. See [External date entry](#external-date-entry).                                                                                                                                                                                                                                                                                                  |
| `packages/coreutils/crates/echo/`                                                                                                                        | Original adapter      | Calls unchanged uutils/coreutils `src/uu/echo` at `07763857f6b9a547742a994b58aef0ccd036198b`; isolated entry, shared `waffle-process.o` startup, and actual WASI write-failure observation, without flag/output logic.                                                                                                                                                                                                                                                                                                                                                        |
| `tools/program-locales/patch.ts`                                                                                                                         | Adaptation            | Transforms only the hash-pinned uutils/coreutils `src/uucore/build.rs` at `dc1efd89948a9ca4c78c3a4b9a6ac891019a8c69` and `07763857f6b9a547742a994b58aef0ccd036198b`. Retains target aliases and replaces catalog discovery with explicit English inputs.                                                                                                                                                                                                                                                                                                                          |
| `tools/program-locales/{prepare,selection,rustc-wrapper,build}.ts`, `generate.rs`                                                                        | Original adapter      | Build-source selection, isolated producer identity, compiler pass-through, transaction lock, catalog generation and receipts. No runtime or command implementation copied.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `packages/diffutils/patches/gnu-wasi.patch`                                                                                                              | Adaptation            | GNU diffutils 3.12 release sources; bounded WASI changes disable unsupported process, signal, timezone and locale recovery APIs. See [GNU diffutils](#gnu-diffutils).                                                                                                                                                                                                                                                                                                                                                                                                             |
| `packages/coreutils/src/bin/nl.rs`, `packages/coreutils/src/bin/nl_bre/`                                                                                 | Original adapter      | Calls unchanged uutils/coreutils `src/uu/nl` and `src/uucore` at `07763857f6b9a547742a994b58aef0ccd036198b`. Links shared `waffle-process.o` startup and translates bounded common BRE styles into upstream's byte regex grammar; no command algorithm copied. See [External nl entry](#external-nl-entry).                                                                                                                                                                                                                                                                   |
| `packages/coreutils/crates/checksums/`                                                                                                                   | Original adapter      | Calls uutils/coreutils checksum packages, `checksum_common` and `uucore` at `07763857f6b9a547742a994b58aef0ccd036198b` through an owned, receipt-sealed dependency patch for selected WASI I/O and escaped checksum records. Isolated workspace, pinned lockfile, and shared `waffle-process.o` startup; no hashing algorithm copied. See [Checksum entries](#checksum-entries).                                                                                                                                                                                              |
| `packages/coreutils/crates/utilities/`                                                                                                                   | Adaptation            | Builds `cat`, `head`, `mkdir`, `seq`, `tail`, and `dd` from uutils/coreutils 0.13.0 at `07763857f6b9a547742a994b58aef0ccd036198b`, MIT. `patches/wasi-utilities.patch` adapts `uu_cat`, `uu_dd`, `uu_head`, `uu_mkdir`, and `uu_tail` for WASI descriptors, seekable stdin, and pre-checked directory modes while keeping `uu_seq` and `uucore` unchanged; `dd` links the `wasm32-wasip1-threads` sysroot. Thin entries, `stdio.rs`, build scripts, and tests are original Waffle adapters using shared `waffle-process.o`. See [Upstream coreutils utilities](#upstream-coreutils-utilities).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `packages/coreutils/vendor/uutils-env/{Cargo.toml,wasi.patch,src/env.rs,src/wasi_support.rs}`                                                            | Adaptation            | uutils/coreutils 0.13.0 `src/uu/env` at `07763857f6b9a547742a994b58aef0ccd036198b`, MIT. Keeps upstream parser, `-S` splitting, environment edits, and `-C` chdir; `wasi.patch` rejects unsupported signal options with status `125`, enables `-a`/`--argv0`, and delegates child execution to `src/wasi_support.rs` (`waffle_process_consumer`) using `std::env::current_dir()` initialized by shared `waffle-process.o`. See [Upstream uutils env](#upstream-uutils-env).                                                                                                   |
| `packages/coreutils/vendor/uutils-ls/{Cargo.toml,wasi.patch,src/colors.rs,src/display.rs,src/ls.rs,src/wasi_mode.rs}` | Adaptation            | uutils/coreutils 0.13.0 `src/uu/ls` at `07763857f6b9a547742a994b58aef0ccd036198b`, MIT. On WASI, `ls -l` builds its type and permission string from libc `st_mode`, and `ls -F` and colors mark FIFOs, sockets, executables and sticky or other-writable directories from it; `src/wasi_mode.rs` is the original stat helper. See [Upstream uutils ls](#upstream-uutils-ls). |
| `packages/coreutils/clear/{compat/termios.h,patches/clear-wasi.patch,LICENSE.ncurses}`                                                                   | Adaptation            | ncurses 6.6 (`20251230`, `X11-distribute-modifications-variant`), archive SHA-256 `355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11`. Compiles unmodified `libtinfo` and `progs/tty_settings.c` with a WASI non-tty `<termios.h>` shim, adds the `xterm-ghostty` alias in `misc/terminfo.src`, flushes stdout in `progs/clear.c` before evaluating `clear_cmd` return status, and links Waffle's `waffle-process.o` profile. See [Upstream ncurses clear](#upstream-ncurses-clear).                                                                                   |
| `packages/jq/scripts/`                                                                                                                                   | Original adapter      | Upstream jqlang/jq 1.8.2 (`34f7186b86743a083a589741b6cea95293524108`) with bundled Oniguruma 6.9.10; zero upstream C patches. Links Waffle's shared `waffle-process.o` startup, deterministic `src/config_opts.inc`, bounded 512 depth macros, `-D_WASI_EMULATED_SIGNAL`, packaging, notices, native jq oracle, upstream `--run-tests` and runtime tests. See [jq WASI packaging](#jq-wasi-packaging).                                                                                                                                                                        |
| `tools/program-build-tools.ts`                                                                                                                           | Original adapter      | WASI build/verifier helper extracted from bash-web `9ef027d7` scripts `wasi-build.ts` and `verify-wasi-guests.ts`. Waffle adds verified optimization and bounded final-program name stripping with original optimizer/derivation adapters; no external Wasm parser is copied.                                                                                                                                                                                                                                                                                                     |
| `packages/awk/patches/wasi-unsupported-ops.patch`, `packages/awk/scripts/`                                                                               | Adaptation            | The One True Awk 20260426 at `5739fd79bcfc75ba7526773d0cf634521f8aca3c`. Preserves the evaluator and real `setjmp` exit behavior. Links Waffle's `waffle-process.o` profile; the WASI-only patch omits unsupported signal and close-on-exec setup and rejects unavailable `system()` and command pipes with no per-program `PWD` hook. See [Optional One True Awk](#optional-one-true-awk).                                                                                                                                                                     |
| `packages/grep/patches/freebsd-grep-wasi.patch`, `packages/grep/scripts/`                                                                                | Adaptation            | FreeBSD `usr.bin/grep` (`2.6.0-FreeBSD`, `releng/14.2`, BSD-2-Clause) at `16a79708d089423ec0c3d32f25e7ca97ae58e97b`. Keeps upstream matching, traversal, and CLI; links Waffle's `waffle-process.o` profile and adapts stdio-only reads, `C` locale selection when `LC_ALL`/`LC_CTYPE`/`LANG` are all absent or empty, NUL-segmented musl `regex(3)` `REG_STARTEND` emulation, `EISDIR`, GNU-compatible `-r`/`-R`/`-H`/`-L`, and broken-pipe `141` exit. See [FreeBSD grep](#freebsd-grep). |
| `packages/tar/patches/wasi.patch`, `packages/tar/scripts/`                                                                                               | Adaptation            | `libarchive` 3.8.11 (`bsdtar`) and `zlib` 1.4; CMake/Ninja WASI build on Waffle's shared patched `wasi-libc` with shared `waffle-process.o` startup (no per-program `cwd`) and the shared libc's file modes, owners and umask, `openat`-based directory fd duplication, deferred mode error checks, and explicit rejections of unsupported ownership, ACL/xattr/fflags/chroot metadata, special nodes, and external filters. See [Optional upstream tar package](#optional-upstream-tar-package).                                                                             |
| `packages/program-support/src/{executor,io,runtime}.rs`, `src/runtime/wasi.rs`                                                                           | Adaptation            | Neutral guest support from bash-web `shell/engine/src/{executor,io,runtime}.rs` and `runtime/wasi.rs` at `ed31b2bf47fe92afa4c9568868f206f35b9add27`. Public lifetime and cancellation hooks, filesystem adapter with a shared `MemoryFs` component walk for lookups and insertions, shared stat and permission flags, guarded logical descriptor lookup and retained endpoint reopen, wire decoders, and original Waffle timers and read-readiness observations. See [Guest program support](#guest-program-support).                                                             |
| `packages/program-support/src/path.rs`                                                                                                                   | Adaptation            | bash-web `shell/engine/src/state.rs` at `e75725598dc33b83a4e3aa4279fafb07b47462cd`, MIT. Join cwd while preserving original operands for guarded lookup. See [Cooperative pathname handling](#cooperative-pathname-handling).                                                                                                                                                                                                                                                                                                                                                     |
| `packages/waffle-relay/server/vendor/web-transport-proto/`                                                                                               | Adaptation            | moq-dev/web-transport revision `8c43c0165d9a0af53f1e5cb3d82320dc32f5ef16`, `rs/web-transport-proto` (crates.io `web-transport-proto` 0.7.0, MIT). Local change: `ConnectRequest` carries the raw `:path` (kept by the decoder, sent by the encoder when set). See [WebTransport CONNECT path](#webtransport-connect-path).                                                                                                                                                                                                                                                        |
| `packages/waffle-relay/server/src/head.rs`                                                                                                               | Adaptation            | The head terminator scan `ends` ports `is_complete_fast` from hyperium/hyper `src/proto/h1/role.rs` at revision `55247767429fb29753f724b467869aa6203db532` (crates.io `hyper` 1.13.0, MIT), so the relay's head reader parses when Hyper would. The reader and replay are original. See [Relay request head reader](#relay-request-head-reader).                                                                                                                                                                                                                                  |
| `packages/waffle-relay/server/src/webtransport/`, `server/src/stream.rs`                                                                                 | Original adapter      | The native relay's WebTransport carrier and shared stream core, written against the public APIs of `web-transport-quinn` 0.14.0 and quinn 0.11. No upstream implementation is copied. See [WebTransport CONNECT path](#webtransport-connect-path).                                                                                                                                                                                                                                                                                                                                |
| `browser/gpu/upstream/{webgpu.yml,webgpu.h,LICENSE}`                                                                                                     | Unchanged copy        | webgpu-native/webgpu-headers `webgpu.yml`, `webgpu.h` and root `LICENSE` at `a1dc77409bb2b8bd80540cbf4b8db219e123e909`, BSD-3-Clause. Exact hashes are checked by the generator.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `browser/gpu/generated/tables.ts`, `tests/fixtures/gpu/waffle_gpu_stream.h`                                                                              | Mechanical derivation | Selected C signatures, descriptor order and numeric enums from the same pinned YAML. Original Waffle opcodes, wire alignment, named lowering metadata and C writer helpers are added explicitly.                                                                                                                                                                                                                                                                                                                                                                                  |
| `browser/gpu/stream.json`, `tooling/gpu-stream*.ts`, `tests/gpu-stream.test.ts`, `tests/fixtures/gpu/{expected,enums,scene-expected}.json`               | Original adapter      | Explicit triangle, scene, compute, bundle, query and copy/draw-state selection, C-to-browser policy, schema tooling and independent expected bytes. No browser implementation or WebGPU IDL enum list copied.                                                                                                                                                                                                                                                                                                                                                                     |
| `browser/gpu/{codec,lowering,replay}.ts`, `tests/gpu-scene-*`, `tests/fixtures/gpu/scene-*.ts`                                                           | Original adapter      | Creation, byte-span uploads, resource unions, explicit layouts, indexed bindings, copy/draw-state and depth/stencil controls against the pinned C schema and browser API. No upstream replay implementation copied.                                                                                                                                                                                                                                                                                                                                                               |
| `browser/gpu/{buffers,payload,metadata}.ts`, `browser/display/{open.ts,generated/graphics-layout.ts}`, `tests/gpu-async-*`                               | Original adapter      | Native mapping epochs, fixed payload ownership, checked C output projection, direct UTF-8 encoding and async controls. No upstream runtime implementation was copied. Geometry constants are generated from original Waffle selection metadata.                                                                                                                                                                                                                                                                                                                                   |
| `browser/display/{service-readers,service-protocol,launch-retention}.ts`, `browser/gpu/{access,command-reader}.ts`                                       | Original adapter      | Exact-service counted admission, queued grant retirement and original-ticket control charge retention. Original Waffle lifecycle code; no upstream implementation copied.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `browser/gpu/method-coverage.json`                                                                                                                       | Mechanical derivation | Individual object method and global function names from the pinned webgpu-headers YAML above, BSD-3-Clause. Coverage categories, pending slices, reasons and selected-call metadata are original Waffle policy; no method implementations copied.                                                                                                                                                                                                                                                                                                                                 |
| `tests/page-runner/framework-dom-page.ts`                                                                                                                | Adapted control       | Synthetic viewport CSS/event fixture based on the exact `@vitest/browser` 5.0.2 distribution. It preserves iframe-only completion matching to expose the concurrency limit and uses the synchronous snapshot reporting contract, not an installed framework replacement. See [Framework operation controls](#framework-operation-controls).                                                                                                                                                                                                                                       |
| `testing/page-runner/framework-trace-page.ts`                                                                                                            | Original adapter      | Captured native Vitest cleanup-channel observation and finite evidence ownership. No upstream message handler, cleanup implementation, or RPC expression copied. See [Framework tester trace observer](#framework-tester-trace-observer).                                                                                                                                                                                                                                                                                                                                         |
| `tools/ci-release-download.ts`, `tools/ci-bootstrap-tools.ts`, CI download actions                                                                       | Adapted code          | bun-wasm at `1bf9291451587b9b36786513dba817e855d470cb` and `b753bcd1fa4aff3089c304286c248a3da8a6e1e6`. Node-compatible API downloads and tool bootstrap, adapted to Waffle paths, inventory-based saves and Cargo input keys. See [CI release downloads](#ci-release-downloads).                                                                                                                                                                                                                                                                                                             |
| `tools/ci-release-cache.ts`, Wasmtime action, CI coverage tests                                                                                          | Original adapter      | Waffle-owned complete-asset inventory, pinned Wasmtime setup, and CI download guards. No external implementation copied. See [CI release downloads](#ci-release-downloads).                                                                                                                                                                                                                                                                                                                                                                                                       |
| `.internal/wit-surface/microsoft-browser-init.patch`                                                                                                     | Adaptation            | Microsoft vscode-wasm `wasm-component-model/src/browser/ril.ts` at `7585d3902cad4948f2f8852006d3714b2a9afb1f`, MIT. Defer the connection imports until their factories are called so the browser entry can initialize. See [WIT surface experiment](#wit-surface-experiment).                                                                                                                                                                                                                                                                                                     |
| `browser/net/lookup/name-lookup.ts`, `browser/net/lookup/address-order.ts`, `browser/net/lookup/inet-text.ts`, `browser/net/lookup/dns-send.ts`, `parsedAnswers` in `browser/net/dns-message.ts` | Adaptation | Ports of musl 1.2.6 `src/network/lookup_name.c` (`__lookup_name`, `name_from_hosts`, `name_from_dns`, `dns_parse_callback` and the destination sort), `res_msend.c` (the retry loop of `__res_msend_rc`), `lookup_ipliteral.c`, `dns_parse.c`, `inet_aton.c`, `inet_pton.c` and `inet_ntop.c`, as vendored by wasi-libc at `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (MIT) with the `waffle-computer/wasi-libc` `waffle-v0.4.5` change to `lookup_ipliteral.c`, rewritten in TypeScript over the kernel forwarder. See [Runtime name lookup](#runtime-name-lookup). |

## Private epoll declarations

The client build takes `EPOLL_CLOEXEC` and the two create declarations from [musl in wasi-libc](https://github.com/waffle-computer/wasi-libc/blob/35a454cc0a3197cac8f56974b337151f0d1dc2bb/libc-top-half/musl/include/sys/epoll.h). Wayland and Weston compile server helpers in the same files as their client helpers. The private header lets the compiler parse those functions. The Wasm linker discards them, and the SDK checks the link map and imports.

## Static keyboard library

The SDK builds [libxkbcommon's core sources](https://github.com/xkbcommon/libxkbcommon/blob/410800e7f09200cdc31dd7416628d71eba807c01/meson.build#L404-L447) unchanged, including the generated `src/xkbcomp/parser.c`. A private `config.h` selects the Waffle sysroot's C library features. The test takes the addresses of the functions listed in [xkbcommon-dl's two binding tables](https://github.com/rust-windowing/xkbcommon-dl/blob/631fcaac6bb5607585527d8e89ddfc26fa8ec285/src/lib.rs#L188-L302) to check static resolution without a dynamic loader.

## Rust Unix standard library

The SDK applies `tools/rust-sdk/std.patch` to [Rust 574ff7d98, library](https://github.com/rust-lang/rust/tree/574ff7d98bd6d037e5236a8453029173b32631fd/library), the rust-src component for nightly-2026-09-15. The changes in `std/src/os` and `std/src/sys` select Unix file descriptors, raw paths, metadata, clocks, entropy and the private Wasm synchronization primitives. Waffle uses the existing NuttX metadata accessors because both C layouts store timestamps in nested timespecs. Startup fills vacant standard descriptors through libc even when the child has no filesystem preopen. Process creation uses the libc spawn path and rejects requests that require a fork fallback. In `library/std/src/sys/process/unix/unix.rs`, a command with an explicit environment passes its captured PATH to `__waffle_spawnp_with_path`. An absent PATH selects the libc default. An empty value searches the child working directory. The parent environment stays unchanged.

For shared memory, `library/std/src/sys/thread_local/mod.rs` selects Rust's Unix pthread key and destructor guard. The generic Wasm guard skips destructors when a pthread returns. Both C and Rust threads now run Rust TLS cleanup on normal exit. In `library/std/src/sys/thread/unix.rs`, Waffle uses a 1 MiB default stack and reports one available CPU until libc can report the process allowance. Programs can still request parallel work.

The changes in `unwind` and `backtrace` select Wasm panic handling without native stack unwinding. `library.patch` pins the SDK libc in the private library workspace manifest and lock. The application workspace keeps its own dependency resolution.

## Rust libc bindings

The SDK stages [rust-lang/libc 0.2.191](https://github.com/rust-lang/libc/tree/ccc2ff4aaab962f7fde7b8edda7379c045b1ca12) with `cargo vendor --locked`. The registry checksum lives in `tools/rust-sdk/libc-source/Cargo.lock`. This lets std and commands that require `^0.2.191` use the same patched crate. The pinned rust-src includes 0.2.189.

`tools/rust-sdk/libc.patch` factors common declarations from `src/wasi/mod.rs` and `src/wasi/p2.rs` into `src/new/common`. Waffle-specific declarations in `src/new/waffle` follow the installed C headers, including the signal handler constants, open flags, variadic calls and opaque spawn storage. The C implementation still owns all host calls.

The shared module includes the `sysconf` keys and file advice constants. Waffle adds principal and group lookups, unnamed semaphores, system identification, process calls and filesystem bindings. The ABI probe compares prototypes against both installed header sets. With [Waffle libc 0.4.21](https://github.com/waffle-computer/wasi-libc/tree/fcf3c2f56248da4b8064fa4efcda869249381b07), it also compares C and Rust function addresses, constants, and layouts for `getgroups`, `getlogin`, `getlogin_r`, `cmsghdr`/`CMSG_*`/`SCM_RIGHTS`/`SO_PEERCRED`, `memfd_create`, `F_GET_SEALS`/`F_ADD_SEALS`, `shm_open`/`shm_unlink`, `PIPE_BUF`, `TIOCSCTTY`, `id_t`/`idtype_t`/`P_*`/`CLD_*`/`waitid`/`siginfo_t::si_{pid,uid,status}`, `ppoll`, `mkostemp`, `gettid`, and `mmap`/`munmap`/`mprotect`/`msync`/`madvise`/`posix_madvise`/`mlock`/`munlock` (`MS_*`, `MADV_*`, `POSIX_MADV_*`). Both profiles report one group with ID 1000 and the login name `user`. Both `statvfs` calls link and return `ENOSYS`.

The SDK's `src/new/waffle/terminal.rs` exposes the terminal API from [Waffle libc 0.4.17](https://github.com/waffle-computer/wasi-libc/tree/5dfbf82247a5ab6d2428806e1390fb716061601a/libc-top-half/musl). Its types and constants follow `include/termios.h` and `arch/generic/bits/termios.h`. The terminal name, foreground process group and pseudoterminal calls follow `include/unistd.h` and `include/pty.h`. The ABI probe checks both installed profiles and sends a carriage return through a pseudoterminal in raw mode.

Both Rust sources use the MIT or Apache-2.0 license. The target generator, staging code, ABI comparisons and test commands are original. The Unix command uses the published same-file and walkdir crates unchanged.

## Device number macros

Neither installed profile includes `sys/sysmacros.h`. The ABI probe uses an unchanged copy of [musl's header in Waffle libc 0.4.17](https://github.com/waffle-computer/wasi-libc/blob/5dfbf82247a5ab6d2428806e1390fb716061601a/libc-top-half/musl/include/sys/sysmacros.h) under the [musl MIT license](https://github.com/waffle-computer/wasi-libc/blob/5dfbf82247a5ab6d2428806e1390fb716061601a/libc-top-half/musl/COPYRIGHT). The probe compares Rust's `major`, `minor` and `makedev` with the C macros across both bit boundaries and the full width of `dev_t`.

## FreeBSD grep

`packages/grep` builds upstream FreeBSD `usr.bin/grep` (`2.6.0-FreeBSD`, BSD-2-Clause) from [`freebsd/freebsd-src`](https://github.com/freebsd/freebsd-src/tree/16a79708d089423ec0c3d32f25e7ca97ae58e97b/usr.bin/grep) (`releng/14.2`, revision `16a79708d089423ec0c3d32f25e7ca97ae58e97b`, files `grep.h`, `grep.c`, `file.c`, `queue.c`, `util.c`) compiled to `wasm32-wasip1` against Waffle's patched `wasi-libc` sysroot and linked with Waffle's `waffle-process.o` profile so relative lookups work from the first constructor. Exact per-file SHA-256 digests and the BSD-2-Clause notice are pinned in `packages/grep/sources.lock.json` and `packages/grep/licenses/LICENSE.freebsd-grep`.

Local changes live exclusively in `packages/grep/patches/freebsd-grep-wasi.patch` (SHA-256 pinned in `packages/grep/build-recipe.json`), with no per-program `runtime_fs.getcwd`, `PWD`, or `chdir()` startup code:

- Removes unused `<bzlib.h>`, `<zlib.h>`, `<sys/cdefs.h>`, and `<sys/queue.h>` includes and guards FreeBSD-only `mmap` behind `#ifdef __FreeBSD__` so WASI uses stdio `read(2)` buffering.
- Calls `setlocale(LC_ALL, "C")` on WASI when `LC_ALL`, `LC_CTYPE`, and `LANG` are all absent or empty (calling `setlocale(LC_ALL, "")` otherwise), leaving the environment unchanged.
- Provides portable `getprogname()` and WASI `err`/`errx`/`warn`/`warnx` implementations (declared by `wasi-libc` `<err.h>` without `libc.a` definitions).
- Emulates `REG_STARTEND` via NUL-segmented calls to musl `regex(3)` and uses NUL-safe, locale-aware UTF-8 multibyte `towupper()` case folding in `litexec` for literal patterns (including pure-literal BRE/ERE and non-empty literal ERE alternations, keeping alternations with empty branches on the regex path; matching GNU `grep` and `fastGrep` under `C` and `C.UTF-8`); under `-a`, matches wholly before or wholly after embedded NUL bytes succeed, while a single regex match spanning across an embedded NUL byte does not match under musl `regex(3)`.
- Matches `--include`/`--exclude` globs against file basenames for recursively discovered files while preserving full-path matching for explicit operands (matching GNU `grep` and `fastGrep`), short-circuits `-q` across operands/recursive `grep_tree` traversal and `-L` on the first match per file, propagates mid-stream `grep_fgetln()` read failures separately from EOF with status `2`, reports `EISDIR` (`Is a directory`, status `2`) for directory operands when directory action is `read`, distinguishes `-r` (`FTS_PHYSICAL | FTS_COMFOLLOW`, matching GNU `grep -r` and `fastGrep`) from `-R` (`FTS_LOGICAL`), clears `-h` when `-H` follows, suppresses `-c` counts when `-l`/`-L` is active, aligns `-L` exit status with GNU `grep` (`0` if any input line matched, `1` otherwise), exits `141` silently on stdout `EPIPE`, and reports non-`EPIPE` stdout flush failures with status `2`.

Original adapters: `packages/grep/scripts/{build-grep,notices,test-build-route}.ts`, `packages/grep/src/{index,plan}.ts`, `packages/grep/tests/grep-wasi.test.ts`, and Waffle's `path_open` capability intersection for non-file `/dev/fd/N` descriptor aliases in `packages/waffle/core/fd-reopen.ts` and `packages/waffle/core/wasi.ts`.

## WIT surface experiment

The experiment applies a small patch to Microsoft's browser runtime abstraction in scratch.
The stock module loads the connection implementation before installing its runtime abstraction.
The patch moves two imports into the connection factories so initialization can finish. The
experiment calls the generator and its synchronous import adapter. The connection factories stay
unused. The Waffle adapter and the WIT interface are original. The generator output retains its
Microsoft header in scratch, and the upstream source tree carries the MIT notice.
[Pinned source and notice](https://github.com/microsoft/vscode-wasm/tree/7585d3902cad4948f2f8852006d3714b2a9afb1f/wasm-component-model)

## GNU diffutils

`packages/diffutils` builds `diff` and `cmp` from the GNU diffutils 3.12 release archive (`diffutils-3.12.tar.xz`, SHA-256 `7c8b7f9fc8609141fdea9cece85249d308624391ff61dedaf528fcb337727dfd`). The source paths and patch are recorded in `packages/diffutils/sources.lock.json` and `packages/diffutils/patches/gnu-wasi.patch`. The patch disables unsupported process, signal, timezone, and locale recovery APIs for WASI and disables locale-specific directory collation (`locale_specific_sorting = false`); it does not replace the comparison algorithms. `configure` disables NLS, `packages/diffutils/scripts/build-diffutils.ts` links Waffle's `waffle-process.o` profile into both `diff` and `cmp`, and Wasm parity checks run through `tools/program-wasi-command.ts`. The build, packaging, and test adapters are original Waffle code. GNU diffutils is licensed under GPL-3.0-or-later.

## Portable TCP transport

The `network/` Rust exception starts from Waffle base `d9973ca6b892ecf4b8a210be5328eb2645207d0d`. Bind candidates, `socket2` dual-stack configuration, byte queues and high-water policy are adapted from bun-wasm PR116's `crates/bunwasm-host/src/net/tcp.rs` and `net/mod.rs` at `4a734933901f5ff4c403925d1589afc2a4ce2e71`. The same file at `e46abe68d70ae82f550b7c111e486f0fafbd5323` is byte-identical to that source. Graceful retirement adapts its `Conn::close`, `is_flushing`, `read_loop` and `write_loop` contracts: preserve admitted output, send FIN, discard unread input and expose writer completion. The consumer still chooses linger and exit deadlines. Native accept, reader and writer threads, mutexes, notification objects and wakeup connections are not copied. Single-threaded WASM state advances through immediate nonblocking host calls and host readiness notifications.

`network/src/native.rs` is Waffle's reference OS adapter, compiled only natively. Its interruptible wait-many and socket-pair control wake are original Waffle glue. Outgoing and accepted TCP_NODELAY retains the source's `run_open` default. Unix SO_REUSEADDR restores the native listener-reuse behavior of the source's standard-library listener. The compiled-WASM EOF test adapts the source's stronger pending-accept close assertion; it does not accept reset as success. Seccomp controls run only in disposable test children. Waffle's original module ABI uses typed binary addresses and transport error kinds. Bun retains JSON/error wording, handles, Node/Bun APIs, engine registration and policy. The virtual Rust namespace adapts Waffle's previous `browser/net/namespace.ts` behavior without granting OS sockets to browsers.

## Process admission ownership

`proc/worker-broker.ts`, `proc/filesystem-codec.ts` and `browser/process-broker.ts`
are original Waffle adapters, based on Waffle revision
`15ba700268b6199e22ef61aa0d9464798c0d9562`. This change separates queued ownership
from supervisor records, gives rejection cleanup a codec-independent discard
capability, and retains external rejection fences through quiescence and disposal.
Acquired consumers bind to the directory, slot and monotonic PID at registration or
supervisor admission. Controllers registered before publication bind through this
broker's adopted root directory before rejection cleanup. Transports retained only
for failed cleanup never establish acquisition authority. Already admitted lifetimes
come from the supervisor admission hook. Payload and acquired-controller
filesystem fences both precede confirmation. Sender-validation failure starts cleanup
for the incoming transfer before propagating the error.
A cleanup-only filesystem codec can release shared reservation tokens without a
process identity; importing still requires an identity. No upstream implementation
was copied or adapted, and no filesystem storage implementation changed.

## Original inode permission adapter

The inode permission implementation in `vfs/permissions.ts` and the WASI adapter are original Waffle code. No upstream implementation was copied.

## Patched wasi-libc preopen scan

`waffle-computer/wasi-libc` (`waffle` branch, `preopen-scan`, pinned by `packages/waffle/scripts/wasi-libc.json`) adapts wasi-libc `libc-bottom-half/sources/preopens.c` at revision `2e6fb9d8ee0c`, the source revision recorded by wasi-sdk 34. The adapted branch handles an open non-preopen descriptor in the fd-3 scan: `fd_fdstat_get` success continues to the next descriptor, `BADF` ends discovery at the first empty slot, and every other error follows the existing error path. `scripts/build-wasi-libc.sh` installs the pinned prebuilt `wasm32-wasip1` sysroot built from that fork with wasi-sdk 34. Consumers must use the resulting sysroot and pin the matching Waffle commit; Waffle does not provide a compatibility path for an unpatched libc scan.

## Extraction provenance

The repository was extracted with its rewritten commit history, including predecessor paths for the WASI shim, filesystem scaffold and memory views.

## Typed process startup failures

The original adapters in `proc/{types,outcome,wait-status,supervisor,abi,worker-client,worker-broker}.ts`
and `browser/{process-broker,worker}.ts` port the generic part of
[bun-wasm pull request 65](https://github.com/waffle-computer/bun-wasm/pull/65) at
`bed7084763154adc8bd33ee6d06eb48873eab559`, to the extracted runtime. Waffle retains
its diagnostic hooks, quiescence fences and lazy adapters. The port adds a typed
startup outcome and shell-facing wait translation without copying Bun or Node code.

## Waffle landing page

| Source                                                                                                                                                        | Class            | Revision and local change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `site/src/components/*.astro`, `site/src/layouts/Page.astro`, `site/src/pages/*`, `site/src/styles/*.css`, `site/src/data/*.ts`, `site/src/scripts/home/*.ts` | Original adapter | Astro renders the shell trace, process table, subsystem drawings and code panels at build time. The catalog reads package manifests. The diagrams share one motion control. Sharp renders the 1200 × 630 social card from the same process board during the build. No upstream code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `site/scripts/*.ts`, optional bundle-analysis hook in `site/astro.config.ts`                                                                                  | Original adapter | The landing smoke check and bundle inspection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `site/src/assets/*.woff2`                                                                                                                                     | Adaptation       | `martian-mono.woff2` is Google Fonts' Martian Mono v6 latin file, subset to Basic Latin, Latin-1 and common punctuation, then instanced with fontTools 4.68.0 at `wdth` 100 with `wght` 400 to 700 (15,312 bytes). `bricolage-grotesque-text.woff2` (33,524 bytes) and `bricolage-grotesque-display.woff2` (66,052 bytes) come from `ofl/bricolagegrotesque/BricolageGrotesque[opsz,wdth,wght].ttf`, version 1.001, in google/fonts at commit `6ce172f74aa355ea43eb964fa4a91570a4d3064d` (SHA-256 `413e7357809ddd12fd80a96a8a396de0e401638d4acd3cb3e37532f0472ac682`). fontTools 4.68.0 `varLib.instancer` limits the text face to `wght` 400:650, `wdth` 100, `opsz` 14 and the display face to `wght` 680:750, `wdth` 90:92, `opsz` 24:96; `pyftsubset` then keeps the same Unicode ranges as `martian-mono.woff2` plus the `tnum` and `pnum` features. Both faces share one family name and split by weight, so body text (up to 650) and headings (from 680) each load only the axes they use. `fredoka-wordmark.woff2` (3,724 bytes, inlined into the page) is Google Fonts' Fredoka v17 latin file, version 2.001 (SHA-256 `ee61b48acab42fcfee4e1c398b03bbae7e09d1be8471779c440a97dc85118c16`), subset with `pyftsubset` to a to z for the wordmark; it keeps the font's kerning. The page at `/` loads 118,612 font bytes in all. The SIL Open Font License allows modified versions, and none of the three families declares a Reserved Font Name. Notices are in `site/public/assets/FONTS-LICENSE.txt`. |
| `site/public/favicon.svg`                                                                                                                                     | Original adapter | A waffle icon drawn for the site in the landing palette.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

The site has no bitmap images or video: the page at `/` draws inline SVG with CSS. Links point to Waffle's GitHub repository and documentation, the Bash Web repository and the `https://bun.waffleos.dev/` Bun sandbox. The program packages listed on the page link to their directories under `packages/`.

## Loopback namespace

`browser/net/{namespace,runtime,host,helper,protocol,ring}.ts` are original Waffle adapters.
The namespace shares localhost listeners across worker rings on the existing
helper thread. New synchronous control replies and read-credit notifications
reuse the existing request transport and ring. Socket ownership follows helper
lifetimes, with no global registry, Bun ABI code or copied upstream implementation.
See [network.md](network.md) for the consumer launcher contract and browser tests.

## Runtime name lookup

`browser/net/lookup/name-lookup.ts` gives `RuntimeNetwork.lookup` and `NetHost.lookupStart` the result a
guest's `getaddrinfo` gets: the same addresses, scope IDs, order and error for the same name,
flags, egress record and `/etc/hosts` bytes. It ports musl 1.2.6 as the pinned wasi-libc builds it
(upstream `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13`, fork tag `waffle-v0.4.21`):

- `src/network/lookup_name.c`: the backend order (literal, `/etc/hosts`, DNS); `name_from_hosts`
  with its `fgets` into a 512-byte line, the `#` cut, the `strstr` match that needs whitespace on
  both sides of the name (lines 64-69) and the 48-address cap; `name_from_dns` with A asked before
  AAAA, its RCODE checks, the replies read last first and `dns_parse_callback`'s cap and length
  checks; `AI_V4MAPPED`/`AI_ALL`; and the destination sort (`defpolicy`, `scopeof`, `prefixmatch`,
  the `DAS_*` key). `browser/net/lookup/address-order.ts` holds the sort.
- `src/network/lookup_ipliteral.c` with the fork's change: a scope must be decimal digits up to
  `UINT_MAX`, since WASI has no interface names.
- `src/network/res_msend.c`, lines 179-271: `browser/net/lookup/dns-send.ts` sends the queries and retries
  them as `__res_msend_rc` does with the synthetic `options timeout:5 attempts:2`. Every query
  goes out at the start and again after `retry_interval` (2.5 s) while it has no accepted reply. A
  `SERVFAIL` reply is sent again at once while the round's `servfail_retry` budget (twice the
  number of queries, reset each round) lasts, and is dropped after that. A reply with any RCODE
  but NOERROR or NXDOMAIN is dropped. The deadline is `t0 + timeout` from the start, by the
  monotonic clock, and is checked before every send and on every reply, so a page that resumes
  after a stall sends no overdue retry and takes no late reply; a query still without a reply then
  is `EAI_AGAIN`.
- `src/network/dns_parse.c`: `parsedAnswers` in `browser/net/dns-message.ts`, including its name
  skip and its use of TYPE's low byte.
- `src/network/inet_aton.c`, `inet_pton.c` and `inet_ntop.c`: `browser/net/lookup/inet-text.ts`, with
  `strtoul` saturating at wasm32's `ULONG_MAX`.

No source is copied. Local changes and reasons:

- DNS goes through the kernel forwarder's in-process `query`, not a UDP socket. The forwarder hands
  the caller the whole answer, as a guest's TCP retry gets it, so `__res_msend_rc`'s TCP path has
  no counterpart, and the port parses the first 4800 bytes as musl does.
- The returned promise belongs to one settle gate (`browser/net/lookup/lookup-gate.ts`): aborting the
  caller's signal, or the start of runtime disposal, rejects it at once with the abort reason or
  the disposal error and cancels the hosts read, retry timers and exchanges underneath, whose later
  results are ignored. A guest has no counterpart.
- The sort asks the kernel's datagram routing (`newSocketSource` in `browser/net/datagram.ts`) what
  a new UDP socket's `connect` and `getsockname` would give, instead of opening one.
- `/etc/resolv.conf` is not read: the synthetic file names only the forwarder and sets no `search`
  or `ndots`. A physical `/etc/resolv.conf` changes what guests do but not runtime lookups.
- A physical `/etc/hosts` over 1 MiB fails the lookup with `EAI_SYSTEM`; musl scans any size.

## Program dependency license texts

`tools/licenses/fluent-langneg-0.13.1-MIT.txt` is the unchanged `LICENSE-MIT` from
projectfluent/fluent-langneg-rs at `7fdc590466ea63ca2367ac10fb1b881fe561f1a8`.
`tools/licenses/intl_pluralrules-7.0.2-MIT.txt` is the unchanged
`intl_pluralrules/LICENSE-MIT` from zbraniecki/pluralrules at
`d0715d5b7cca72e228d6e6c4de154bd30dfdd06a`. The crates declare a choice of MIT
or Apache-2.0, but their published archives omit those files. Their `.cargo_vcs_info.json`
records identify these commits. The notice generator verifies those recorded revisions
and the copied text hashes before including the MIT texts. No dependency code is changed.

The checksum utilities add three more MIT-only crates whose archives omit license text.
`tools/licenses/nugine-simd-d74c030d-MIT.txt` is the unchanged root `LICENSE` from Nugine/simd at
`d74c030d9dc4f3cae02146d1f497ff62726ef09a`, recorded by both base64-simd 0.8.0 and vsimd 0.8.0.
`tools/licenses/blake2b_simd-1.0.5-MIT.txt` is the unchanged root `LICENSE` from
oconnor663/blake2_simd at `47714dc3c424e82213d7f2eb4a833e3843017be5`.

## Xargs explicit-command adapter

`packages/findutils/vendor/uutils-xargs/src/lib.rs` adapts uutils/findutils
`src/xargs/mod.rs` at `505421d4e03586efeb7b9c55adf057599e192e0a` (MIT).
`vendor/uutils-xargs/provenance.json` records the upstream hash, current files and
reversible `wasi.patch`. The original Waffle adapter calls the singular
`waffle-process-consumer` for executable lookup, exact argv/environment/cwd,
inherited descriptors, typed child outcomes and cancellation/retirement. An owned
closed-writer pipe (`runtime_proc.pipe`) supplies child EOF for stdin-driven input;
`-a` preserves stdin. `packages/findutils/scripts/build-findutils.ts` links Waffle's
libc profile. The first relative lookup uses the host cwd. Empty byte-delimited items are retained. Default print-only
echo and rejected replacement/parallel modes remain explicit. No shell, host fallback,
copied process protocol or new runtime controller is introduced. The controlled C test
utility (`tests/fixtures/xargs-child.c`) is original test-only code linked with the
same libc profile, never a shipped command.

## Find WASI adaptation

`packages/findutils/vendor/uutils-find` adapts uutils/findutils 0.11.0 at
`505421d4e03586efeb7b9c55adf057599e192e0a` under the MIT license, archive
SHA-256 `6b2426289c34e78256c2e3de7ac9486d08227faf11b46ea004cf3cd1ae52a545`.
`packages/findutils/provenance/find.source.json` pins the vendored files and
`packages/findutils/vendor/uutils-find/wasi.patch`, and
`packages/findutils/provenance/source.json` records the relocation from bash-web
`9ef027d7b8544be7d2d84ee59beea8adf0b33cd8`. Local edits touch `Cargo.toml`,
`src/lib.rs`, `src/find/mod.rs`, `src/find/matchers/mod.rs`,
`src/find/matchers/entry.rs`, `src/find/matchers/printf.rs`, and
`src/find/matchers/type_matcher.rs`. The vendored crate exports only `find`, has no
`[workspace]` table (upstream has none either) so it joins the root workspace as a
member, and reports invalid `-files0-from` records with a failing
status while stopping after read errors. `packages/findutils/scripts/build-findutils.ts`
links Waffle's `waffle-process.o` profile and
`packages/findutils/src/bin/find.rs` has no per-program `PWD` `set_current_dir` hook.

In `src/find/matchers/mod.rs`, the WASI-only parser guard rejects unsupported
predicates before matching or traversal begins. Alongside `-exec`, `-execdir`,
`-ok`, and `-okdir`, it rejects `-uid`, `-gid`, `-user`, `-group`, `-nouser`,
`-nogroup`, and `-fstype` because WASI has no file ownership or mount-type
metadata. Rejecting them during parsing stops upstream's non-Unix matcher stubs
from running against absent metadata.

Preview 1 has no FIFO filetype, so Rust's `std` reports a FIFO, a socket or a
device as an unknown file type. In `src/find/matchers/entry.rs`, the WASI-aware
`FileType::of` converts `std`'s type and, when it is unknown, asks libc's `stat`
or `lstat` (through rustix) for the entry's type. All three conversions use it:
`WalkEntry::file_type`, which caches the result so an entry is stat'd once, the
`-xtype` matcher in `src/find/matchers/type_matcher.rs`, and `-printf %Y` in
`src/find/matchers/printf.rs`. rustix has no FIFO or socket `FileType` on WASI, so
the mode is classified with the `libc` crate's `S_IF*` constants, which match
wasi-libc's. `-type`, `-xtype` and `-printf %y`/`%Y` then name `p`, `s`, `c` and
`b`.

## Ripgrep WASI adaptation

`packages/ripgrep` builds BurntSushi/ripgrep at
`6892bc2b7efe5909cbbeec8f757ed2c4c76b1d30` (MIT OR Unlicense, archive SHA-256
`bc5a3bc1c3d58a192a3c4731c6f2aa159e74b007ce6200d7f6ef05d8fb4e000e`) with
`--no-default-features`. `packages/ripgrep/patches/ripgrep-wasi.patch` adapts five
upstream files. `crates/cli/Cargo.toml` enables `libc` on WASI and
`crates/cli/src/lib.rs` checks stdin with `libc::fstat`. In
`crates/core/flags/hiargs.rs`, both builds reject `--mmap`, `--pre`, `--search-zip`
and `--hostname-bin`.

The root `Cargo.toml` adds the `wasi-threads` feature because the pinned Rust compiler
reports the same target configuration for both WASI triples. The packaged command
keeps the single-thread check in `hiargs.rs`. Only the `wasm32-wasip1-threads` gate
enables the feature, leaving thread selection to ripgrep. Its parallel walker calls
two methods in `crates/ignore/src/walk.rs` that returned "unsupported platform" on WASI.
The patch builds entries from the directory entry or `fs::metadata` without a Unix inode.

The build and notice scripts and the native and WASI tests are original Waffle
adapters. Both builds use the shared `waffle-process.o` from their target's sysroot.

## External echo entry

`packages/coreutils/crates/echo` is an original MIT adapter to unchanged
uutils/coreutils `src/uu/echo` and `src/uucore` at
`07763857f6b9a547742a994b58aef0ccd036198b`. The source receipt and copied root
license are in the coreutils family. An echo-only linker observer records actual
nonempty EBADF writes while preserving syscall results; the existing uucore
post-hook reports the failure that Rust stdout suppresses. It does not parse
arguments or duplicate echo output logic. Native closed-stdout suppression remains
a separately recorded limitation. The runtime, shared process consumer and older
coreutils implementations are unchanged.

## Memory group sources

The memory group owner, member imports and broker integration are original Waffle code. The cumulative member-page policy, fresh-growth clearing rules and member-incarnation-or-group pin ownership in `group/state.ts` are also original adapters, with no upstream implementation copied. `shm_route_group` converts ownership so shared regions can survive their creator's physical stop, using the existing owner request path and quota. The Chromium fixture image is adapted from the Engines track's unpublished 2026-10-29 shared-memory prototype `member.c`, which proved that one PIE image instantiates into one shared `WebAssembly.Memory` at several bases. The adaptation replaces `memory.grow` with `runtime_shm.group_grow`, adds `runtime_shm` region and futex calls, and runs a command loop that the test page drives through the member's own statics. Its group-pin import and command are original Waffle test additions for compiled-import and creator-stop coverage.

## English program catalog build scripts

`tools/program-locales/patch.ts` adapts uutils/coreutils `src/uucore/build.rs`
under the MIT license. The two original file hashes and upstream revisions are
recorded in `tools/program-locales/sources.json`. The generated patched source
retains the original copyright header and, for revision
`07763857f6b9a547742a994b58aef0ccd036198b`, its target configuration aliases.
Waffle replaces the upstream directory scan with its original single-program
English catalog generator. The build wrapper never edits the dependency caches.
Original dependency identities and license notices remain unchanged.

The wrapper, input selection, generation, locking, and proof collection are original
Waffle adapters. They record source and generated hashes separately from final guest
hashes. The shipped command code and uucore language fallback are not patched.
See [English program catalogs](contributor/program-builds.md#english-program-catalogs) for coverage and build identities.

## Program artifact finalization

`tools/program-build-tools.ts` originated in bash-web `9ef027d7`, from
`scripts/wasi-build.ts` and `scripts/verify-wasi-guests.ts`. The supported
`@waffle-os/runtime/tooling` export packages these canonical sources with their
optimizer and derivation dependencies. Package preparation copies exact source
bytes and emits Node modules; generated copies are not edited. Packaged derivations
bind the original source hashes and Waffle build commit rather than a consumer's
Git checkout. The libc builder and scanner patch still come only from the explicit
`recipe.waffle` directory. Its original byte reader
now rejects integers outside the Wasm u32 range. Waffle's original `stripWasmNames`
removes only complete custom sections whose name is exactly `name`, retaining every
other encoded byte. The original `stageProgram`, `program-optimize.ts` and
`program-derivation.ts` adapters run pinned external Binaryen before the existing
verifier, then apply that byte transform and bind both steps to final staged bytes.
No Binaryen implementation is copied into this repository. Named compiler inputs,
locale proofs and accepted Python producer receipts remain unchanged. Optimized code
is verified while names remain available; final hashes follow stripping. Python's
separate derivation preserves its original producer identity.

## External nl entry

`packages/coreutils/src/bin/nl.rs` is an original MIT adapter to unchanged
uutils/coreutils `src/uu/nl` and `src/uucore` at
`07763857f6b9a547742a994b58aef0ccd036198b`. The pinned dependency owns numbering,
file traversal, byte input/output, help, and diagnostics. The source receipt is
`packages/coreutils/provenance/nl.source.json`; the family notices retain upstream
MIT licenses and production dependency notices.

The original `nl_bre` module normalizes numbering-style arguments with upstream's
option parser. It follows the original Waffle grep adapter's common BRE literal,
operator, and branch-anchor rules at Waffle `19b3a67`. Backreferences are explicitly
rejected, so this does not claim complete GNU BRE parity. Matching is byte-oriented.
There is no native command, Bash, or second-runtime fallback. The nl-only TypeScript
oracle runs GNU separately as a test reference and compares identical inputs.

## jq WASI packaging

`packages/jq/sources.lock.json` pins the official `jq-1.8.2.tar.gz` release archive (`34f7186b86743a083a589741b6cea95293524108`, SHA-256 `71b8d6e8f5fe81f6c6d0d110e3892251f6ce76ed095abd315e26e6e1193af3af`), which bundles Oniguruma 6.9.10 and decNumber. No upstream C files are patched. The original Waffle build script compiles jq for `wasm32-wasip1` against Waffle's shared patched `wasi-libc` sysroot and links `waffle-process.o` (shared K2 cwd routing before constructors) with `--with-oniguruma=builtin`, `--disable-docs`, `-D_WASI_EMULATED_SIGNAL`, `-lwasi-emulated-signal`, a 1 MiB C stack, a 256 MiB memory cap, deterministic sanitized `src/config_opts.inc`, and all seven `MAX_*_DEPTH` macros set to `512`. Packaging, license notice assembly, exact native `jq-1.8.2` oracle checks, upstream `--run-tests`, non-root cwd qualification through `tools/program-wasi-command.ts`, and Waffle runtime tests are original Waffle adapters. Declared WASI profile limits are recorded in `packages/jq/docs/compatibility.md`.

## Optional upstream tar package

`packages/tar/sources.lock.json` pins the `libarchive` 3.8.11 (`bsdtar`) and `zlib` 1.4 release tarballs, their SHA-256 digests, `packages/tar/patches/wasi.patch`, and the verified license closure (`BSD-2-Clause`, `BSD-3-Clause`, public domain `archive_parse_date.c`, selected `CC0-1.0` branch for `archive_blake2*`, `Zlib`, and `wasi-libc`). The WASI patch guards all changes with `#ifdef __wasi__` so the native oracle compiles from the same tree. It duplicates directory descriptors via `openat(fd, ".")`, runs deferred directory `chmod` checks via `archive_write_close`, surfaces `ENOTSUP` for unsupported SUID/SGID/file-sticky bits under `-p` and special nodes, and rejects unsupported ownership, metadata flags, and external compression filters explicitly. File modes, owners and the umask come from the [shared libc](#shared-libc-file-modes) unchanged. Guest `cwd` links Waffle's shared patched `wasi-libc` CRT (`waffle-process.o`) with no per-program `cwd` shim, verified through `tools/linked-artifacts.ts` (`tar-libarchive-c`). See `packages/tar/docs/compatibility.md`.

## External date entry

`packages/coreutils/crates/date/src/main.rs` is an original MIT adapter to unchanged
uutils/coreutils `src/uu/date` and `src/uucore` at
`07763857f6b9a547742a994b58aef0ccd036198b`. Upstream owns date parsing,
formatting, timezone resolution, file timestamps, and wall-clock reads. Working
directory setup comes from Waffle's `waffle-process.o` profile,
and the entry rejects the parsed `set` option on every target before execution.
It cannot set the native host clock during verification.
The optional date-localization feature is disabled under the family's English-only
locale policy. No date parser, timezone data, clock data, or command implementation
is copied or fabricated. The receipt is
`packages/coreutils/provenance/date.source.json`. GNU date is a hash-pinned test
oracle only, never a production fallback. A declared fixed clock belongs only to
the Node WASI comparison fixture. The actual runtime test uses the real clock and
file metadata on the caller's single runtime.

## Checksum entries

`packages/coreutils/crates/checksums` builds `b2sum`, `cksum`, `md5sum`, `sha1sum`, `sha224sum`,
`sha256sum`, `sha384sum`, `sha512sum` and `sum` from uutils/coreutils revision
`07763857f6b9a547742a994b58aef0ccd036198b`, under MIT. The checksum algorithms, streaming reader
and record parser remain upstream. `scripts/prepare-checksum-source.ts` exports that exact revision
into `packages/coreutils/.sources/checksums`, applies
`crates/checksums/patches/selected-io-and-escaped-records.patch` and seals every generated file in
a receipt. The patch makes absent standard descriptors fail only when selected, propagates
verification write errors and decodes escaped checksum records once. Working directory setup comes
from Waffle's `waffle-process.o` profile (`runtime_fs.getcwd`, not `PWD`), with
no local cwd adapter.

Locale selection embeds only the utility's English catalog, the common uucore catalogs and, for
every utility except legacy `sum`, `checksum_common`. It accepts the owned dependency only through
its receipt hash and keeps the generated catalog source in each proof.
`packages/coreutils/provenance/checksums.source.json` records package paths, upstream hashes, the
patch hash, license and fixture identity. GNU coreutils 9.12 is a version- and hash-checked test
oracle, never a runtime fallback.

## Optional One True Awk

`packages/awk` builds the authoritative `onetrueawk/awk` archive at `5739fd79bcfc75ba7526773d0cf634521f8aca3c` (SHA-256 `14b636bec87f5817012d883b9b318e808eee28881a7b4388f92ef6b5f940d7ef`). The package keeps its Lucent license and upstream `FIXES`. `packages/awk/scripts/build-awk.ts` links Waffle's `waffle-process.o` profile from the patched `wasi-libc` sysroot so relative lookups work from the first constructor, with no per-program `PWD` or `chdir()` hook. `packages/awk/patches/wasi-unsupported-ops.patch` omits native `SIGFPE` and close-on-exec setup and rejects unavailable `system()` and command-pipe operations; it leaves expression evaluation, parsing, field processing, and nonlocal exit unchanged. Real `setjmp` and `longjmp` use the shared sysroot's `libsetjmp.a` and standard Wasm exception handling. Package notices retain incorporated `wasi-libc` notices. Native oracle fixtures build from the same archive and patch with the WASI guards inactive, and Wasm parity checks run through `tools/program-wasi-command.ts`. Build, tests, catalog, and receipts are original Waffle adapters.

## Guest program support

`packages/program-support` owns the neutral executor, cancellation, descriptor and
filesystem code originally extracted from bash-web. The public hooks follow
`shell/engine/src/executor.rs`, `io.rs`, `runtime.rs` and `runtime/wasi.rs` at
`ed31b2bf47fe92afa4c9568868f206f35b9add27`, under the retained MIT license.

The directory page reader, Preview1 filestat decoder, runtime permission decoder,
buffered source and weak endpoint behavior are reused without shell policy.
Waffle makes the existing cancellation and event registrations public, adds a
kind-and-id readiness notification that releases its registry borrow before waking,
and exposes stack measurements only for tests or the opt-in `stack-observation`
feature. `WasiAbi::with_inherited_fds` accepts the embedding's launch metadata and
uses the existing bounded root-preopen scan. Shell process groups, access requests,
signals and prompt imports remain in bash-web.

Waffle's deadline registry, fused `Sleep`, poll-timeout conversion and
non-consuming read-readiness dispatch are original additions. They extend the
existing executor and descriptors so consumers do not copy scheduling or I/O
internals. Runtime read observation uses one existing kind-0, zero-time
subscription and never dispatches other waiters. No upstream implementation or
new host ABI is copied. The existing `proc/abi.ts` zero-time read scan reports
regular files ready without entering pending-I/O or shared-offset waits;
positive and indefinite poll waits retain their completion semantics.

In `packages/program-support/src/io.rs`, `MemoryFs` now routes `stat`, `open`,
`mkdir`, `set_executable`, `read_file`, `write_file`, and `open_dir` through one
component-by-component walk. Paths with `.`, `..`, or repeated slashes, such as
`./-input` from bash-web, could miss existing files or insert unnormalized keys.
Walking each component in order verifies every traversed directory before
applying `..`, rejects trailing slashes on non-directories, and keeps lookup
and insertion keys canonical across `MemoryFs` operations.

In `packages/program-support/src/runtime/wasi.rs`, `WasiAbi::stat` passes the same
lookup flag to `path_filestat_get` and `runtime_fs.path_permissions_get`. The adapted
bash-web code at `ed31b2bf47fe92afa4c9568868f206f35b9add27` forwarded the flag only to
`path_filestat_get`. Matching final-symlink rules prevent link permissions from
being combined with target metadata. The host flag support in
`packages/waffle/core/wasi.ts` is original Waffle code.

Cooperative opens in `packages/program-support/src/{io,runtime}.rs` and
`src/runtime/wasi.rs` route original path components through a guarded filesystem lookup.
The runtime adapters use `runtime_fs.path_open_cooperative` to confirm direct logical aliases
and `runtime_fs.fd_reopen_alias` to reopen the retained endpoint. MemoryFs records read-only
mount authority on native open descriptions. The host lookup and result leases in Waffle's
TypeScript VFS and WASI code are original adapters.

[Program-support APIs](../packages/program-support/docs/api.md) lists the public
contracts. Native public-API tests cover descriptor lifetime, allocation accounting,
cancellation, reentrant notification, stat and directory decoding. The WASI library
check compiles the import adapter without building any guest program.

## Cooperative pathname handling

`packages/program-support/src/path.rs` adapts `join_cwd` from bash-web
`shell/engine/src/state.rs` at `e75725598dc33b83a4e3aa4279fafb07b47462cd` under the retained MIT
license. Joining retains empty and absolute operands, dots, parent components, repeated slashes,
and trailing slashes for the filesystem to check.

## Upstream coreutils utilities

`packages/coreutils/crates/utilities` builds `cat`, `head`, `mkdir`, `seq`, `tail`, and `dd` from
[`uutils/coreutils`](https://github.com/uutils/coreutils/tree/07763857f6b9a547742a994b58aef0ccd036198b)
`0.13.0` at revision `07763857f6b9a547742a994b58aef0ccd036198b` under the MIT license (root
`LICENSE` SHA-256 `29953405eaa3dcc41c37d1621d55b6a47eee93e05613e439e73295029740b10c`).
`packages/coreutils/provenance/utilities.source.json` pins every upstream manifest, source file,
English locale catalog, and the patch digest. `uu_seq` and `uucore` stay unpatched.
`dd` reports progress from a worker thread, so it links the `wasm32-wasip1-threads` sysroot; the
other utilities link `wasm32-wasip1`.

`packages/coreutils/scripts/prepare-utilities-source.ts` exports that revision into
`packages/coreutils/.sources/utilities`, applies
`packages/coreutils/crates/utilities/patches/wasi-utilities.patch` (SHA-256
`1d707c1ef029f7f4bc585cd141364a77acb65bf9114bec390bf021342c60e1d5`), and seals the generated tree in
`waffle-source.json`. The patch edits six upstream files only for WASI behavior:

- `src/uu/cat/src/cat.rs`: opens non-stdin operands before stat on WASI so `/dev/null`,
  `/dev/stdin`, and `/dev/fd/N` work, rejects directories via zero-right `fd_fdstat_get`, checks
  initial stdin state on `-`, and emits operand diagnostics immediately when observed so earlier
  errors are reported before a later broken stdout pipe exits `141`.
- `src/uu/dd/src/dd.rs`: takes descriptor 1 directly for standard output on WASI, where Rust's
  standard library cannot duplicate a descriptor (`try_clone_to_owned` is unsupported on
  `wasm32`), so `dd` without `of=` writes to stdout. `dd` closes that descriptor when the copy
  ends, which changes only its own descriptor table.
- `src/uu/head/src/head.rs`: enables seekable stdin continuation on WASI through
  `ManuallyDrop<File>` on fd 0 with an initial closed-stdin check, skips seek restoration when
  `FD_SEEK` is unavailable so `FD_READ | FD_TELL` descriptors stay usable, falls back to streaming
  backward scans when metadata is unavailable, and updates `find_nth_line_from_end` and
  `head_backwards_on_seekable_file` to preserve nonzero starting offsets on seekable inputs.
- `src/uu/mkdir/src/mkdir.rs`: rejects `-m` bits outside Waffle's `01777` directory mask with
  `ENOTSUP` before mutating the filesystem, applies explicit `-m` modes on newly created leaf
  directories through `__wasilibc_find_relpath` and `runtime_fs.path_filestat_set_mode`, and
  removes the newly created leaf if setting its mode fails.
- `src/uu/tail/src/paths.rs` and `src/uu/tail/src/tail.rs`: reads initial stdin state for
  `stdin_is_bad_fd`, routes `/dev/stdin` through `tail_stdin`, limits the pre-open `metadata()`
  not-found guard to Windows so `/dev/null` and `/dev/fd/N` open cleanly, rejects opened directory
  descriptors in `open_wasi_file` via zero-right `fd_fdstat_get`, and falls back to
  `unbounded_tail` when `file.metadata()` is unavailable on stat-less readable pipes.

Original Waffle adapters in this crate and family are `crates/utilities/src/stdio.rs`,
`crates/utilities/src/bin/{cat,dd,head,mkdir,seq,tail}.rs`, `crates/utilities/build.rs`,
`crates/utilities/tests/utilities.rs`, `scripts/prepare-utilities-source.ts`,
`scripts/build-utilities.ts`, `scripts/utilities-source.test.ts`, `tests/utilities-wasi.test.ts`, and `tests/dd-wasi.test.ts`.
`stdio.rs` records initial `fd_fdstat_get(0)` and `fd_fdstat_get(1)` before file opens, exports
`waffle_fd_is_dir` via `fd_fdstat_get`, and wraps `__wasi_fd_write` so nonempty writes to an
initially closed fd 1 fail with `EBADF` without touching a reused descriptor. Broken stdout pipes
are handled by Waffle's kernel `SIGPIPE` delivery rather than a local `stdio.rs` shim. Working
directory setup comes from Waffle's `waffle-process.o` profile, with no local cwd
hook. Each binary
embeds only its own English catalog and the two common `uucore` catalogs through
`tools/program-locales`.

## Upstream uutils env

`packages/coreutils/vendor/uutils-env` vendors `src/uu/env` from
[`uutils/coreutils`](https://github.com/uutils/coreutils/tree/07763857f6b9a547742a994b58aef0ccd036198b)
`0.13.0` at revision `07763857f6b9a547742a994b58aef0ccd036198b` under the MIT license (root
`LICENSE` SHA-256 `29953405eaa3dcc41c37d1621d55b6a47eee93e05613e439e73295029740b10c`).
`packages/coreutils/vendor/uutils-env/provenance.json` pins every upstream source digest
(`upstreamManifestSha256` `02d68cd6c9ea4380294e61fa7c67a5fbfb4ee45853eed63a65497db988099b46`) and
local file digest. `packages/coreutils/scripts/notices.ts` verifies the vendored file and license
digests before emitting `dist/THIRD_PARTY_NOTICES.txt`. `src/diagnostics.rs`, `src/native_int_str.rs`,
`src/split_iterator.rs`, `src/string_expander.rs`, `src/string_parser.rs`,
`src/variable_parser.rs`, and `locales/{en-US,fr-FR}.ftl` remain unmodified upstream files.

Local changes are recorded in `packages/coreutils/vendor/uutils-env/wasi.patch` (SHA-256
`52ba71b2c33aaff64c65e67f57989ef0c1af455d75b50c8a29500efe72823017`):

- `src/env.rs` (upstream SHA-256
  `fc6a2c309165889137e53342ce721aced87280b5db6c375cbb9383ae2f9a2880`): gates Unix-only and non-WASI
  execution imports and `make_error_no_such_file_or_dir` off WASI, calls
  `wasi_support::validate_options(matches)` during option parsing, enables `-a`/`--argv0` on WASI,
  and dispatches child execution to `wasi_support::run_program(&prog, &arg0, args)`. Upstream
  argument parsing, `-S` string splitting, environment mutation, printing, and `-C`/`--chdir`
  handling stay intact with no per-program `runtime_fs.getcwd` bootstrap.
- `Cargo.toml` (SHA-256 `80d39c18ce42589e936b114e40422771d8acbab243503b5238e23fe27946a52f`): adds
  `waffle-process-consumer` for `target_os = "wasi"` and resolves `uucore` from the pinned
  workspace source.

Original Waffle adapters are `packages/coreutils/vendor/uutils-env/src/wasi_support.rs` (SHA-256
`e14da8d468a6fb91ebc9a96a2c17b4bf6dce5a51c4f0dc58d2af809d27cb5e23`) and
`packages/coreutils/src/bin/env.rs`. `wasi_support.rs` rejects unsupported signal options
(`--ignore-signal`, `--default-signal`, `--block-signal`, `--list-signal-handling`) with status
`125`, reads `std::env::current_dir()` (updated by upstream `-C`/`--chdir` when passed), resolves
the target executable against `PATH`, launches the child through `waffle_process_consumer::run`
with `inherited_descriptors()`, and maps host and interrupt errors to POSIX `env` exit codes
(`125`, `126`, `127`, or `128 + signal`). `src/bin/env.rs` is a thin entry linking shared
`waffle-process.o` with no local cwd hook.

## Upstream uutils ls

`packages/coreutils/vendor/uutils-ls` vendors `src/uu/ls` from
[`uutils/coreutils`](https://github.com/uutils/coreutils/tree/07763857f6b9a547742a994b58aef0ccd036198b)
`0.13.0` at revision `07763857f6b9a547742a994b58aef0ccd036198b` under the MIT license (root
`LICENSE` SHA-256 `29953405eaa3dcc41c37d1621d55b6a47eee93e05613e439e73295029740b10c`).
`packages/coreutils/vendor/uutils-ls/provenance.json` pins every upstream source digest and local
file digest. `packages/coreutils/scripts/ls-source.test.ts` checks that the pinned upstream files
with `wasi.patch` applied are the vendored sources, and `packages/coreutils/scripts/notices.ts`
verifies the vendored digests before emitting `dist/THIRD_PARTY_NOTICES.txt`. `src/config.rs`,
`src/dired.rs`, `src/output.rs`, and `locales/{en-US,fr-FR}.ftl` remain unmodified upstream files;
upstream's `src/main.rs` and benches are not vendored, as `packages/coreutils/src/bin/ls.rs` is the
entry.

Preview 1 has no FIFO filetype and Rust's stable `std` names only files, directories and symbolic
links on WASI, so upstream's non-Unix branches print `-` and placeholder permission bits for every
entry and never classify a FIFO or socket. Local changes are recorded in
`packages/coreutils/vendor/uutils-ls/wasi.patch` (SHA-256
`480b3285e40cc9a80e7e5b43717be0b5613e3ce70886f449d1784b86eb02a5dd`):

- `src/display.rs`: on WASI, the long format takes its type and permission string from
  `wasi_mode::permissions`, and `classify_file` adds `|` to a FIFO, `=` to a socket and `*` to an
  executable regular file.
- `src/colors.rs`: on WASI, the FIFO, socket, device, setuid, setgid, executable, sticky and
  other-writable indicators come from `wasi_mode::indicator`, both for `LS_COLORS` codes and for the
  lscolors styles, so GNU's built-in colors apply without `LS_COLORS` and `ln=target` colors a link
  by its target's mode. lscolors classifies these by mode only on Unix. The `mode` bit constants
  are shared with the WASI helper.
- `src/ls.rs`: declares the WASI-only `wasi_mode` module and gives `PathData` a WASI-only cache for
  the entry's `st_mode`.
- `Cargo.toml` (SHA-256 `8562fb4be890a8dbb68bc166a5666b3e249b9d52ffed05582b914efb8e3fc4d9`): resolves workspace dependencies to
  explicit versions, `uucore` from the pinned Git source, adds `rustix` with `fs` for
  `target_os = "wasi"`, and drops upstream's SELinux and SMACK features, whose gated code stays inert.

The original Waffle helper is `packages/coreutils/vendor/uutils-ls/src/wasi_mode.rs` (SHA-256
`7acfd4bdfc5dfb66176b0d4008d32d0913e705ca068b0f1cda83683420f5fed1`). It calls libc's `stat` or `lstat` through
rustix, following a final link only when ls dereferences the entry, and classifies `st_mode` with
uucore's portable `uucore::fs::mode` constants, because rustix has no FIFO or socket `FileType` on
WASI. The long format formats the mode with upstream `uucore::fs::display_permissions_unix`, and
falls back to upstream `display_permissions` when the entry cannot be stat'd. Each entry is stat'd
at most once, and only when the long format, `-F` or a color needs its mode.

## Pipe slot lifetimes

`proc/pipes.ts` extends Waffle's original ring implementation at
`1722b65e81b1b37d3931d9fc1e078ee33d8b4b8d`. Header offset 36 holds a finite incarnation
and a synchronous mutation count. The counter prevents delayed payload, close, revoke and
relay operations from changing a replacement slot. Writer reuse continues cursors and old
committed records; reader reuse waits for full relay recovery. A terminated section owner
quarantines its slot. The registry retains append-only cells and its unchanged default cap.
The earlier wrap/copy scheme originated in Waffle's `browser/worker.ts` SharedPipe, not an
external source. These lifetime rules and host allocation hook are original adapters, with
no upstream code copied or adapted. Paged ring storage, with a per-pipe page pool and
writer-reserved pages, is an original design modeled on the Linux `pipe_buffer` page ring
(`fs/pipe.c`); no Linux code was copied or adapted.

## Preview 1 launch socket adapter

`browser/preview1-network.ts`, `browser/preview1-network-types.ts` and
`browser/preview1-socket.ts` are original Waffle adapters based on the injected connector at
`ad4afb4eb2a374a841dbfbcf7136e4c8399e63e6`. They retain the helper on the responsive owner,
carry a ring and MessagePort to the worker, and wrap each NetHost connection in a shared
socket description. The descriptor and WASI changes add standard Preview 1 socket operations,
readiness and directional shutdown. The WAT and C fixtures are original test programs.
No Bun, Node, wasi-libc or other upstream implementation was copied or adapted for this work.
The existing wasi-libc patch remains unchanged.

## WebTransport CONNECT path

The native relay server (`packages/waffle-relay/server`) serves WebTransport with `web-transport-quinn` 0.14.0 over quinn 0.11. Before it accepts a session it must check the request's route on the bytes the client sent. The pinned `web-transport-proto` 0.7.0 decoder builds `ConnectRequest::url` with `Url::parse`, which resolves dot segments, turns backslashes into slashes and drops tabs and newlines, and its QPACK decoder is private, so the original `:path` cannot be recovered from the public API.

`server/vendor/web-transport-proto/` is crates.io `web-transport-proto` 0.7.0, published from moq-dev/web-transport revision `8c43c0165d9a0af53f1e5cb3d82320dc32f5ef16` (`rs/web-transport-proto`), with its benches, tests, changelog and README removed and the MIT license file added. The one source change is in `src/connect.rs`: `ConnectRequest` gains `raw_path: Option<String>`, set to the decoded `:path` bytes in `decode_headers` and `None` for locally built requests. The encoder sends `raw_path` verbatim when it is set, so the server's tests can send route aliases that `Url` would normalize away. Its `Debug` output is unchanged, so a query string is not logged. `server/Cargo.toml` applies it with `[patch.crates-io]`. Once an upstream release exposes the raw path, the vendored copy is deleted.

The carrier itself (`server/src/webtransport/`) and the stream core it shares with WebSocket (`server/src/stream.rs`) are original code that uses only the public APIs of `web-transport-quinn` and quinn.

## Relay request head reader

`packages/waffle-relay/server/src/head.rs` reads each request head before Hyper sees the connection, so a peer holding a partial head costs only that head's bytes. To reach the same verdict as Hyper on the same bytes, it follows Hyper 1.13.0's read order: one read per parse decision, a full parse of the first read, then a fresh parse only once newly read bytes hold a head terminator. `ends` is that terminator scan, `is_complete_fast` in `src/proto/h1/role.rs` at [hyperium/hyper revision `55247767429fb29753f724b467869aa6203db532`](https://github.com/hyperium/hyper/blob/55247767429fb29753f724b467869aa6203db532/src/proto/h1/role.rs), rewritten with `starts_with` and otherwise unchanged. Recheck it when the relay moves to a new Hyper release.

## GPU stream schema foundation

`packages/waffle/browser/gpu/upstream/webgpu.yml` is an unchanged copy of
webgpu-native/webgpu-headers `webgpu.yml` at
`a1dc77409bb2b8bd80540cbf4b8db219e123e909`, SHA-256
`9268864efc29edc2e4fa40949643d14ae5bf6664447eadfccdeaefe7e14d130b`.
The adjacent unchanged BSD-3-Clause `LICENSE` has SHA-256
`17420d366df90c474bd70ad474694956cdb7fc64be70387a49a45458c4152d22`.

The checked-in TypeScript tables and C fixture header mechanically derive selected C argument
order, struct members and numeric enums from that source. The C header describes wire bytes,
not native C struct padding, and uses Waffle-prefixed names so it can be included alongside
`webgpu/webgpu.h`. Its cursor writes explicit little-endian bytes. It is fixture support, not a
C client library.

The selection file and generator are original Waffle code. The instance root, callback-result
handles, event callback omission, surface output/status replies, queue property, WGSL chain,
automatic pipeline layout, dictionary names and supported browser enum mappings are explicit
Waffle adaptations. YAML does not supply these browser semantics. Unsupported values remain
classified and rejected by the tooling's lowering checks. No WebGPU IDL list was copied.

The independent expected-byte and enum files were written against the corrected wire contract
and the pinned upstream C declarations before any replay implementation. `check:gpu-stream`
checks both generated outputs and hashes the YAML, license, selection, generator, layout tooling
and independent fixture inputs. This foundation activates no runtime GPU capability.

The textured-scene extension derives buffer, texture, sampler, bind-group and pipeline-layout
descriptors from the same pinned `webgpu.yml`. Upload lowering replaces the C data pointer and
paired size argument with an explicit byte span. Binding-layout arms, bind-group resource unions,
whole-size and copy-stride sentinels require named policies rather than native C layout copies.
The browser member names and policies were checked against `gpuweb/gpuweb` `spec/index.bs` at
`4e829b310ba7381034b93b974eb1a6aabfb464f7`. No specification prose, IDL enum list or browser code
is copied. Independent scene byte vectors extend the generation freshness inputs. Bounded native
controls exercise the generated stream against Chromium WebGPU; they do not substitute for the
compiled guest scene or complete G1.

The compute extension derives synchronous pipeline creation, compute-pass descriptors and the
complete ordinary compute-pass command inventory from the same YAML pin. Its original adapters
reuse constant records, automatic layouts, timestamp sentinels and checked numeric conversion.
Immediate data replaces the C pointer and size with one byte span. Browser names, immediate
layout size and WGSL immediate-address-space controls were checked against the same pinned
`spec/index.bs` and `wgsl/index.bs`. Independent compute vectors are freshness inputs. Native
shader-written readback controls are trusted host observations, not guest G2 mapping support.

The bundle/query extension derives the complete render-bundle encoder inventory, query descriptors
and pipeline binding-layout getters from the same pinned YAML. The generator preserves the C
receiver/result order, array counts, integer alignment and immediate pointer/size pairing. Bundle
records use a typed resumable encoder cursor and bind the guest-owned finish result. Query types
and browser dictionary members use explicit mappings. These are original adapters, not copied
browser code. Independent bundle/query literals are freshness inputs. SwiftShader pixel and query
controls use trusted-host readback only and do not claim G2 mapping or compiled guest acceptance.
The existing compute-native controls are still not CI-wired.

The copy/draw-state extension derives command-encoder copies, clear, debug commands, render-pass
immediates, indirect draws, render state and explicit buffer/texture destruction from the same
pinned `webgpu.yml`. Opcodes 69–88 append to the unchanged 1–68 layouts. The C copy-buffer
layout becomes the browser's flat copy dictionary. Stride and whole-size sentinels use named
policies, and immediate data replaces only the C pointer and size pair. These mappings and tests
are original adapters. The single `depth24_plus_stencil8` format maps explicitly to
`depth24plus-stencil8` for stencil-state controls. Acquired frames expose their actual native
texture, with separate discard bookkeeping. No browser implementation, specification prose or IDL enum list is copied.
Independent copy/draw byte literals are generation freshness inputs. Native SwiftShader controls
use trusted-host readback to check row offsets, draw state and destruction validation. They do
not qualify compiled guests, guest G2 mapping, full G1, or untested hardware. These native controls
are not currently all CI-wired.

## GPU method coverage classification

`packages/waffle/browser/gpu/method-coverage.json` mechanically derives method and global function
names from `webgpu-native/webgpu-headers/webgpu.yml` at
`a1dc77409bb2b8bd80540cbf4b8db219e123e909`, under the adjacent BSD-3-Clause license.
The per-declaration classifications, reasons, pending slices and selected-call metadata are
original Waffle policy. `tooling/gpu-coverage.ts` and `tests/gpu-coverage.test.ts` are original
validation adapters. They parse the pinned YAML with Bun, reject missing or stale entries and
compare selected calls with the existing stream and generated lowering metadata. They copy no
WebGPU implementation and implement no future C client.

## GPU asynchronous output schema

The unchanged `browser/gpu/upstream/webgpu.h` is from webgpu-native/webgpu-headers
`webgpu.h` at `a1dc77409bb2b8bd80540cbf4b8db219e123e909`, under the adjacent BSD-3-Clause
license. The generator checks its hash with the YAML and license. The source-ABI control
compiles against this real header, not a reconstructed sentinel declaration.

The geometry-only `browser/display/generated/graphics-layout.ts` contains original Waffle
arena constants generated from selection metadata, not native C padding or upstream code.
It keeps display and guest startup independent of the full GPU metadata tables.

The G2 tables and generated wire header derive selected calls 107 through 120, completion
kinds 16 through 19 and output structures from the same YAML. Mutable C outputs and callback
signatures are checked before pointer removal. Both kinds of extensible output structure
encode an explicit empty chain. Payload-directory constants and source-size sentinel
normalization are original Waffle protocol rules. Independent literals cover these bytes.

## Framework operation controls

The synthetic viewport controls in `tests/page-runner/framework-dom-page.ts` adapt
`page.viewport` in `@vitest/browser` 5.0.2 `dist/context.js` and the CSS/done/fail
route in `dist/client/__vitest_browser__/orchestrator-M9828UZ-.js`. The exact npm
archive is pinned in `bun.lock` with SHA-512
`nX9xXZ/j8YfU7KTeFa+tpSP331SbI81qBQTASRlcopYeaTgBerNmJryzHXHrFOW0NYldd3Dn5gw651zGnmaQzw==`.
The upstream package uses the MIT license.

The fixture uses a synthetic iframe identifier, local HTTP provider dispatch and
renamed window-message events instead of the framework's BroadcastChannel and
RPC. It retains iframe-only completion matching, CSS resizing and done/fail
ordering. These adaptations isolate sequential sizing, same-size completion,
restoration and the concurrent-call correlation limit without importing original
tests. Its reporting calls now use snapshot factories and await real synthetic lifecycle
boundaries. This changes only the local observation adapter, not the upstream viewport
algorithm or clocks. They do not qualify the installed ordinary page method or an official
screenshot callback. Fixture callback bytes are explicitly not a DOM image.

The shared host operation boundary, callback scopes, recursive joins, local
closure fact, document invalidation and transport ownership checks are original
Waffle adapters. They copy no SDK screenshot, image conversion or filesystem
implementation. Consumer registration and mutable-context integration remain
consumer-owned work.

The reporting reservation, scalar heartbeat failure/cancellation protocol and CPU realm controls
are original Waffle adapters. They copy no Vitest hooks or RPC implementation. The CPU controls
promote the retained reporter-fault reproducer's use of actual reporter, collector and owned host
paths. The later paired consumer owns the exact installed Vitest patch and its provenance.

## GPU reader retirement

The display service fence, grant frame lease and physical read adapter are original Waffle
implementations. No upstream path or revision applies. They preserve the existing ring format
and guest ABI while closing dedicated-service access before page retirement. The ticket receipt
listener and retain-only accounting rules are also original adapters. They retain original charges
across independent shared-buffer clones and late delivery, without identifying backing by wrapper
equality or charging an open clone again.

## Framework tester trace observer

`testing/page-runner/framework-trace-page.ts` is original Waffle code against
`@vitest/browser` 5.0.2. The inspected distribution paths are `dist/client.js`,
`dist/client/__vitest_browser__/orchestrator-M9828UZ-.js`, and
`dist/client/__vitest_browser__/tester-COH68OX9.js`. The client's SHA-256 is
`e5a46a0da670e50e7cce2f3eb367c1403911a8c7459f368c058b177a37604270`.

The adapter uses the actual native channel constructed from the own-data session
identity and matches own-data `event`, `iframeId`, and `messageId` fields. It observes
the successful terminal post after the original cleanup catch and trace finishing.
It copies none of Vitest's handler, cleanup, RPC, or error serialization code.
Waffle owns admission, bounded snapshots, physical receipts, and the distinct final
disposal authorization.

## CI release downloads

`tools/ci-release-download.ts` and `tools/ci-bootstrap-tools.ts` adapt bun-wasm
`scripts/ci-release-download.ts` and `scripts/ci-bootstrap-tools.ts` at
`1bf9291451587b9b36786513dba817e855d470cb`. The setup action comes from
`.github/actions/setup-tools/action.yml` at the same revision. The release cache
and Rust cache actions start from bun-wasm `.github/actions/release-downloads/action.yml`
and `.github/actions/rust-build-cache/action.yml` at
`b753bcd1fa4aff3089c304286c248a3da8a6e1e6`.

Waffle changes script paths to `tools/`, keeps the bootstrap installer private,
requires a token for uncached CI release requests, and saves cache snapshots only
after the completed asset inventory grows. The bootstrap restores setup-bun's
`bunx` symlink and safely recreates it when a job provisions Bun again.
The Rust action uses the requested Cargo target key in place of a commit SHA.
This lets two commits with the same build inputs share compiler objects without
uploading a new archive for each commit. sccache still checks each compilation.
The inventory hashes original-URL keys, not temporary signed URLs or credentials.
Warm jobs restore the same snapshot without saving a duplicate. Local non-CI use retains unauthenticated fetching. Binaryen 133, sccache 0.19.0,
wasi-sdk 34, jq 1.8.2, Wasmtime 49.0.3, Bun 1.4.4, the original Node selectors,
relay image archives, program publication inputs, and `@shaulavo/standards`'s
pinned `structure-lint` 0.1.2, `actionlint` 1.7.12, and `cccc` 1.10.2 archives
(pre-populated into the standards archive cache by `tools/ci-standards-tools.ts`)
use this transport. Existing checksums and executable checks remain in their
callers.

`tools/ci-release-cache.ts`, the Wasmtime action, and the coverage tests are
original Waffle adapters. `test:ci` loads the transport and coverage tests through
`packages/waffle/tooling/ci-paths.test.ts`. New remote setup actions require an
explicit download audit. Workflow setup restores the release cache before Bun
or Node installation and saves only a changed complete-asset inventory at the end.
The relay image publish job requires the hosted Ubuntu runner's existing Buildx
instead of installing another moving release. GNU FTP, curl.se, codeload, npm
registry traffic, and GitHub artifact transfers are outside the release endpoint
change.

## Page continuity lock observation

The page bootstrap captures the existing manager methods before importing the cross-tab fixture.
The observer records page-owned continuity requests and candidates for their existing release-time
queries. It makes no request or query of its own and never reads query snapshots. The evaluator's
existing diagnostic reply carries the bounded scalar records. Query association uses evaluator job
identity, not a native request identifier. Every query association remains ambiguous, even for one
job and one candidate. A query does not consume a candidate, since another same-job caller may
have issued it. It cannot identify a holder or prove physical Worker survival.

The captured methods receive their original receivers and arguments, except for the transparent
callback wrapper. That wrapper preserves the callback receiver, arguments, return value and thrown
value. Request and query callers receive the original Promise. Nonthrowing Promise observers add
microtasks and mark observed rejections handled, so this diagnostic is not scheduling-neutral.
It does not change the caller's settlement. Arbitrary error text is omitted because it can contain
workspace tokens; only known error names, the thrown value's type and finite errno survive.
Records contain no lock name, Lock object, callback, runtime capability or query snapshot.
The page and projector retain the first eight records and recent records within the 32-record and
8 KiB limits. Aggregate trimming removes records from the largest page first and preserves each
page's prefix as long as its overall bound permits; dropped counts remain explicit.

## Native page observation sources

`testing/page-runner/inspector-plist.ts` adapts the owner's original bounded binary-plist codec from the November 6, 2026 `bun-inspector-owned-page-dev/wir/plist.ts` diagnostic. Its four-byte framing and binary-plist parsing are retained. Equivalent allocation-free ASCII and surrogate checks replace the original regular expression and ES2024 string helper for the repository lint and ES2023 type target. It is not an Apple or Appium implementation copy.

`inspector-endpoint-receipt.ts` adapts the same original diagnostic family's `bun-inspector-native-helper/adapter/receipt.ts`. It retains exact receipt validation and removes control-mode parsing and the hard-coded device. The sole SafariDriver supplies the selected Simulator ID.

`inspector-stream.ts`, `safari-observer.ts`, `inspector-endpoint.ts`, and `browser-observation.ts` are original adapters. WIR selectors, sender/destination keys and target wrappers follow Appium `appium-remote-debugger` revision `cb98aa8766f71a9baed712ee21e6779d8a812b4e`, `lib/rpc/remote-messages.ts` and `lib/rpc/rpc-message-handler.ts`. Domain events follow WebKit revision `4c54bb31e84b34d1ea49748e55bcdbad1499629a`, `Source/JavaScriptCore/inspector/protocol/Worker.json`, `Network.json`, and `InspectorWorkerAgent.cpp`. These are protocol references, not copied implementations or a claim about installed Safari.

The local transport owns actual writes and both inner and outer Target replies through `HostConsumers`. Missing or refused replies fail command settlement, including startup continuation and shutdown. Boundary-aligned EOF is accepted only during owned socket close; unexpected or truncated EOF remains loss. It reduces events before completing a later received reply. It does not use the old diagnostic controller, pause-on-start, Automation, Inspector application execution, cache mutation, or a second WebDriver session. Worker enable's startup wait is released only by the promptly owned `Worker.initialized` handshake. Native endpoint discovery requires an explicit receipt and existing read-only helper path. The adapter invokes that helper for fresh exact-device metadata, compares the live boot/process/socket binding with the receipt and checks the current socket node. It does not scan private profiles or bundle a helper binary. Exact installed event coverage and ordering against WebDriver completion remain unproved until real execution.

The peer-close boundary in `host-drive.ts` and `browser-observation.ts` is an original adapter.
It follows playwright-core 1.65.2, resolved by `bun.lock`: server `Page` close awaits page
closure in `packages/playwright-core/src/server/page.ts`; WebKit `WKPage.closePage` and
`WKBrowser._onPageProxyDestroyed` calling `WKPage.didClose` in `server/webkit/wkPage.ts`
and `wkBrowser.ts` involve no all-Worker termination join. Since 1.65, page disconnect also
calls `clearWorkers`, which closes each server `Worker` synchronously and emits its `close`
event; that is bookkeeping, not a wait for the Worker's thread to end. The cached
`lib/coreBundle.js` SHA-256 is
`874451b4e7acf90cda4330be42db2259c9e5036c22150f18016f04768434234c`.
These are behavior references. No implementation is copied, and they establish no Safari
Worker termination or physical thread-death proof.

## Binaryen runtime helpers

`browser/net/network.buffer.js` derives from owned Rust plus runtime helper implementation emitted by Binaryen [src/wasm2js.h](https://github.com/WebAssembly/binaryen/blob/version_132/src/wasm2js.h) and [src/tools/wasm2js.cpp](https://github.com/WebAssembly/binaryen/blob/version_132/src/tools/wasm2js.cpp) at `version_132`. This is a generated derivation, separate from Waffle's original loader/ABI adapter. The canonical npm package is `binaryen@132.0.0`, integrity and executable digest pinned in `tooling/network-translator.ts` and the isolated tool lockfile. Bun invokes it explicitly. The native Binaryen 133 program optimizer is unrelated.

The producer adds only a fixed attribution/input-SHA header and `export` before the generated factory. It changes no helper implementation or Wasm bytes. The generated header retains Copyright 2015 WebAssembly Community Group participants from both upstream source headers. It names Binaryen, version and Apache-2.0, pointing to the shipped `LICENSES/Apache-2.0.txt`. The selected npm payload contains an Apache-2.0 LICENSE and no NOTICE file. Provision verification checks that condition and fails for a new NOTICE or license mismatch, requiring an attribution audit. Source and dist copies retain the generated header and license in the prepared archive.

### Ordinary page console observation

`testing/page-runner/console-observation.ts`, `safari-console.ts`, and
`playwright-observer.ts` are original adapters. The Console domain and direct-worker
forwarding use WebKit revision `3d3257150c40a1aabdc5f8b48d5b33d0413674cb`,
`Source/JavaScriptCore/inspector/protocol/Console.json`,
`Source/JavaScriptCore/inspector/agents/InspectorConsoleAgent.cpp`, and
`Source/WebCore/inspector/agents/InspectorWorkerAgent.cpp` as protocol references.
Classification follows the original oracle's Playwright 1.65.2 behavior in
`packages/playwright-core/src/server/webkit/wkPage.ts` and `wkWorkers.ts`.
Page JavaScript errors preserve the pageerror classification. Other errors use the
console type mapping, including direct-worker messages. Optional protocol fields
remain optional. No upstream implementation is copied.

The observer records one bounded error and any observation loss. It sends worker
Console enable before the existing initialization handshake, without awaiting the
worker reply. Its final page reply freezes the observed stream synchronously. This
does not drain independent worker channels. The console controls qualify routing
and short worker lifetimes separately; protocol source alone does not establish
native Safari support or desktop parity. Guest code is not instrumented.

## Upstream ncurses clear

`packages/coreutils/clear/` builds `clear` from pinned upstream `ncurses 6.6`
(`20251230`, `https://ftp.gnu.org/gnu/ncurses/ncurses-6.6.tar.gz`,
archive SHA-256 `355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11`)
under the `X11-distribute-modifications-variant` license. The upstream paths are `progs/clear.c`,
`progs/clear_cmd.c`, `progs/tty_settings.c`, `ncurses/tinfo/`, `misc/terminfo.src`,
and `COPYING` (SHA-256 `708999f95527e1ffa670c6fce288c6c600cb477dd04afcc1171422b3dd4ee226`).
`packages/coreutils/provenance/clear.source.json` pins the archive, license, and patch
digests, and `packages/coreutils/clear/LICENSE.ncurses` retains the exact
upstream `COPYING` text for `dist/THIRD_PARTY_NOTICES.txt`.

Local changes are limited to one file:

- `packages/coreutils/clear/patches/clear-wasi.patch` edits two upstream files:
  it adds the `xterm-ghostty` alias to the `ghostty` entry in `misc/terminfo.src`
  before `MKfallback.sh` generates `fallback.c` so `TERM=xterm-ghostty` resolves
  without VFS terminfo files, and it adds `check_stdout()` in `progs/clear.c`
  after `-V` and after `clear_cmd(opt_x)` (before evaluating `clear_cmd`'s `ERR`
  return) so closed stdout (`EBADF`) and write errors exit 1 with a `write failed:`
  diagnostic, including when `clear_cmd` emits `E3` without a `clear` capability.

`clear` builds against Waffle's common patched `wasi-libc` profile
(`tools/program-build-tools.ts`, including `<termios.h>` and `tcgetattr`/`tcsetattr`
from `tty.patch`) and links `waffle-process.o` for filesystem and process calls.

Original adapters: `packages/coreutils/scripts/build-clear.ts` (source verification,
unmodified native `ncurses 6.6` oracle and `tic`/`infocmp` builder, safe same-filesystem
cache publication, and WASI cross-compilation),
`packages/coreutils/scripts/clear-source.test.ts`,
`packages/coreutils/scripts/test-clear.ts`,
`packages/coreutils/tests/clear-wasi.test.ts`, and
`packages/coreutils/provenance/clear.source.json`. No other upstream code is copied.

## WASI Preview 1 command cwd routing

The Waffle fork adapts `libc-bottom-half/sources/{posix,at_fdcwd,chdir,getcwd,preopens}.c`
from [wasi-libc at 2e6fb9d](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13).
Its original `waffle-process.c` selects the hooks in `waffle-fs-hooks.c`. Libc takes one base
for both operands of a rename or link. It copies the matching prefix while the table is locked
so a preopen reset cannot free it during `chdir`. Discovery checks `fd_fdstat_get` after either
`BADF` or `INVAL` from `fd_prestat_get`. The command and reactor entry points need no cwd setter.

The host profile, stock Node command runner and linked artifact checks are original Waffle code.
The process object precedes libc at final link so an unmodified program can use pipes and descriptor
duplication without opting into fork.

## WASI Preview 1 process surface

`waffle-computer/wasi-libc` (`waffle` branch, `process-descriptors`, pinned by `packages/waffle/scripts/wasi-libc.json`) adapts these upstream files from [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (for wasi-sdk 34.0; wasi-libc is Apache-2.0 with LLVM Exception / MIT, cloudlibc is BSD-2-Clause, musl is MIT):

- `libc-bottom-half/headers/public/__header_fcntl.h`: `O_CLOEXEC` becomes `0x20000000`, a bit that `openat` passes to neither `path_open` fdflags nor oflags.
- `libc-bottom-half/cloudlibc/src/libc/dirent/opendirat.c`: starting in `waffle-v0.4.19`, directory streams request `O_CLOEXEC` at open time. With the process profile, a concurrent spawn cannot inherit the descriptor.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: through `waffle-v0.4.16`, `open(O_CLOEXEC)` calls `__waffle_fd_cloexec` after the open. This leaves two separate operations on a shared descriptor table. The [open profile](host-abi.md#libc-profile-imports) accepts close-on-exec at descriptor installation.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/fcntl.c`: on Preview 1, `F_GETFD` and `F_SETFD` call `__waffle_fd_cloexec`, and `F_DUPFD` and `F_DUPFD_CLOEXEC` call `__waffle_fd_dupfd` after rejecting a negative minimum. Preview 2 and 3 keep upstream's code.
- `libc-bottom-half/CMakeLists.txt`: compiles the weak defaults into Preview 1 `libc.a` and builds the opt-in object `lib/wasm32-wasip1/waffle-process.o` with `_WASI_EMULATED_SIGNAL`.
- `libc-top-half/CMakeLists.txt`: installs musl's `<sys/wait.h>`, which upstream wasi-libc leaves out, so its `WIFEXITED`, `WEXITSTATUS`, `WIFSIGNALED` and `WTERMSIG` macros are reused unchanged.
- `libc-top-half/musl/include/sys/wait.h`: exposes `wait`, `waitpid`, and `waitid` (`idtype_t`, `P_ALL`, `P_PID`, `P_PGID`, `WEXITED`, `WSTOPPED`, `WCONTINUED`, `WNOWAIT`), keeps `wait3` and `wait4` hidden, and keeps musl's `#include <signal.h>` under the outer POSIX/XOPEN/GNU/BSD guard without requiring `_WASI_EMULATED_SIGNAL`.
- `libc-top-half/musl/include/unistd.h`: declares `getpid` without upstream's deprecation and declares `getppid`. [Fork PR 28](https://github.com/waffle-computer/wasi-libc/pull/28) adds the Preview 1 declaration of `__waffle_fill_stdio` in `waffle-v0.4.15`.
- `libc-top-half/musl/include/signal.h`: declares `kill`.

Original Waffle code for the process profile:

- [Fork PR 30](https://github.com/waffle-computer/wasi-libc/pull/30) adds `libc-bottom-half/headers/private/wasi/waffle_open.h` in `waffle-v0.4.17`. It defines the open hook over `runtime_fs.path_open_mode`. The definition is strong in `libc-bottom-half/sources/waffle-fs-hooks.c` and weak in `libc-bottom-half/sources/waffle-process.c`, so either object supplies the same hook and linking both retains one definition. The private `__WAFFLE_OFLAGS_CLOEXEC` flag in `libc-bottom-half/headers/private/wasi/waffle_posix.h` lets `openat.c` request close-on-exec during installation, including on read-only opens.

- `libc-bottom-half/sources/waffle-process.c`: implements `__waffle_fill_stdio` over `runtime_proc.fill_stdio` so runtimes can fill missing standard streams without opening a path. It also defines `pipe`, `pipe2`, `dup`, `dup2`, `dup3`, `__dup3`, `getpid`, `getppid`, `kill`, `wait`, `waitpid`, `waitid`, `posix_spawn`/`posix_spawnp`, and the strong `__waffle_fd_cloexec` and `__waffle_fd_dupfd`, over `runtime_proc.pipe2`, `fd_dup`, `fd_cloexec`, `process_id`, `parent_process_id`, `kill`, `probe_process`, `signal`, `waitid`, `spawn`, `start_status`, `release_start_status`, and `poll`. `wait`, `waitpid`, and `waitid` route exclusively through `runtime_proc.waitid` (zero `wait`/`wait_pid` imports), and `posix_spawn` passes `"observeStart": true` and calls `release_start_status` on every exit path. After a successful non-zero self-`kill`, it checks for a fatal signal (`RP_SIGNAL_CHECK_FATAL`) and invokes `waffle-signal.c`'s hidden `__waffle_signal_dispatch()` so deliverable handled signals run before `kill` returns. It encodes wait statuses in the Linux layout that musl's macros decode.
- `libc-bottom-half/sources/__waffle_process_default.c`: weak `__waffle_fd_cloexec` and `__waffle_fd_dupfd` with upstream's Preview 1 behaviour, so guests without the object import nothing from `runtime_proc`.
- `libc-bottom-half/headers/private/wasi/waffle_process.h`: the private prototypes the two share with `fcntl.c` and `openat.c`.

musl's syscall wrappers in `src/unistd` and `src/process` were not copied; Waffle's definitions call the kernel imports directly, and `kill` and `waitpid` combine several. The fixtures `packages/waffle/tests/fixtures/libc-process.c` and `libc-cloexec-stock.c` are original Waffle tests; they run on Waffle Workers through `packages/waffle/tests/libc-fixture-browser-runner.ts`.
## WASI Preview 1 POSIX wiring

`waffle-computer/wasi-libc` (`waffle` branch, `posix-wiring`, pinned by `packages/waffle/scripts/wasi-libc.json`) adapts these upstream files from [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (for wasi-sdk 34.0; wasi-libc is Apache-2.0 with LLVM Exception / MIT, cloudlibc is BSD-2-Clause, musl is MIT):

- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: on Preview 1, an access mode of 0 becomes `O_RDONLY`. Linux code assumes `O_RDONLY` is 0 and passes no access bits for a read-only open; upstream rejects that with `EINVAL`.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/fcntl.c`: on Preview 1, `F_GETLK`, `F_SETLK` and `F_SETLKW` call `__waffle_fd_lock` instead of failing with `ENOTSUP`.
- `libc-bottom-half/CMakeLists.txt`: compiles the original `libc.a` units below into Preview 1 `libc.a` and builds `waffle-locks.o` as an installed startup object beside `waffle-process.o`.
- `libc-top-half/CMakeLists.txt`: installs musl's `<grp.h>`, `<paths.h>`, `<syslog.h>` and `<sys/syslog.h>`, which upstream wasi-libc leaves out, and compiles musl's `syslog.c`. `<paths.h>` is unchanged musl.
- `libc-top-half/musl/include/grp.h`: hides `fgetgrent` and `putgrent`, which read and write group files Waffle does not have.
- `libc-top-half/musl/include/time.h`: declares `tzset`, `tzname`, `daylight` and `timezone`.
- `libc-top-half/musl/include/unistd.h`: declares `chown`, `fchown`, `lchown` and `fchownat` so portable callers compile.
- `libc-top-half/musl/src/time/__tz.c`: upstream wasi-libc compiles out musl's timezone loader and only has UTC. The patch defines `tzname` as `{"UTC", "UTC"}`, `daylight` and `timezone` as 0, and an empty `tzset`.
- `libc-top-half/musl/src/misc/syslog.c`: without a syslog daemon there is no socket to send to, so every message takes musl's undelivered path. `LOG_CONS` writes to `/dev/console` and `LOG_PERROR` copies the message to stderr in musl's format. `LOG_PID` uses `getpid` through a weak reference and omits the pid when nothing provides it. Locks use wasi-libc's `WEAK_LOCK`.

These files created by the patch are original Waffle code:

- `libc-bottom-half/sources/waffle_group.c`: a minimal lookup stub, not a group database. It knows one fixed group, gid 1000 named `user`, with no supplementary members, and reads no files. `getgrgid`, `getgrnam`, their `_r` forms, `getgrent`, `setgrent`, `endgrent` and `getgrouplist` answer from it. `setgroups` and `initgroups` fail with `EPERM`, as for any unprivileged Linux user. The principal's ids move to one shared definition when `stat` reports inode owners.
- `libc-bottom-half/headers/private/wasi/waffle_locks.h`, `libc-bottom-half/sources/__waffle_locks_default.c` and `libc-bottom-half/sources/flock.c`: the lock hooks `__waffle_fd_lock` and `__waffle_flock`, their weak `ENOTSUP` defaults, and `flock`, which upstream does not build. Without `waffle-locks.o` a program keeps upstream's `ENOTSUP` for record locks, gets `ENOTSUP` from `flock`, and imports nothing from `runtime_fs`.
- `libc-bottom-half/sources/waffle-locks.c`: the opt-in object. It calls `runtime_fs.fd_lock` and `runtime_fs.fd_flock` (see [Advisory file locks](host-abi.md#advisory-file-locks)) and, as on Linux, leaves a free `F_GETLK` range unchanged except for `l_type`.
- `libc-bottom-half/sources/waffle_chown.c`: `stat` does not report owners yet, so `chown`, `fchown`, `lchown` and `fchownat` fail with `ENOSYS`. `fchownat` first rejects flag bits other than `AT_SYMLINK_NOFOLLOW` with `EINVAL`, as Linux does.

The fixture `packages/waffle/tests/fixtures/libc-posix-wiring.c`, its shared helpers in `libc-fixture.h` and the runner `packages/waffle/tests/libc-fixture-browser-runner.ts` are original Waffle tests.

## POSIX signals in the shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `signals`, pinned by `packages/waffle/scripts/wasi-libc.json`) changes [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (for wasi-sdk 34.0; wasi-libc is Apache-2.0 with LLVM Exception / MIT, its musl tree MIT).

Adapted upstream files:

- `libc-top-half/musl/include/{signal.h,unistd.h}`: drops the `_WASI_EMULATED_SIGNAL` `#error` and declares `sigaction`, `sigprocmask`, `pthread_sigmask`, `sigpending`, `sigsuspend`, `pause`, the `sigset_t` helpers, `siginfo_t` and `struct sigaction` for wasm32. `SIG_HOLD` and `sigevent` stay unavailable. In `waffle-v0.4.15`, [fork PR 27](https://github.com/waffle-computer/wasi-libc/pull/27) casts 0, -2, and -1 to the handler type for `SIG_DFL`, `SIG_IGN`, and `SIG_ERR`, respectively. This leaves table slot 1 free for a real handler.
- `libc-top-half/musl/arch/wasm32/bits/signal.h`: drops the same gate and defines musl's generic `SA_*` flag values.
- `libc-bottom-half/headers/public/__typedef_sigset_t.h`: musl's `sigset_t` layout in place of wasi-libc's `unsigned char` placeholder.
- `libc-top-half/musl/src/include/signal.h` and `src/internal/locale_impl.h`: remove the WASI guards around `__sigaction` and the hidden `__lctrans_cur`, which musl's `psignal` and `strsignal` need.
- `libc-top-half/musl/src/signal/psignal.c`: removes wasi-libc's `stderr` override, since `psignal` now builds as upstream musl wrote it.
- `libc-top-half/CMakeLists.txt`: compiles musl's `src/signal/{psignal,sigaddset,sigdelset,sigemptyset,sigfillset,sigismember,signal,sigprocmask}.c` and `src/string/strsignal.c` into `libc.a`. These sources are compiled from the pinned archive, not copied into this repository; only the three below change.
- `libc-top-half/musl/src/signal/{sigaddset,sigdelset,sigfillset}.c`: musl reserves signals 32 to 34 for its threads implementation; Waffle reserves only 32 and 33, and 34 is its `SIGRTMIN`. `sigaddset` and `sigdelset` accept 34, and `sigfillset` includes it.
- `libc-bottom-half/CMakeLists.txt` and `libc-bottom-half/signal/CMakeLists.txt`: build `sources/{waffle-abort.c,waffle-signal-ops.c,waffle-signal-dispatch.c,waffle-signal.c}` into `libc.a`, and `libwasi-emulated-signal.a` from an empty unit. The patch deletes wasi-libc's emulation in `libc-bottom-half/signal/signal.c`.
- `libc-bottom-half/sources/abort.c`: calls the weak `__waffle_abort` hook before trapping.
- `libc-bottom-half/cloudlibc/src/libc/{unistd/write.c,sys/uio/writev.c}`: call weak `__waffle_fork_check_pipe_landing(EPIPE)` on broken-pipe writes in Phase 1 fork child mode; `read`/`readv`/`ioctl` keep upstream behaviour with zero C-side signal dispatch hooks.

Original Waffle files:

- `libc-bottom-half/sources/waffle-abort.c`: `__waffle_abort` raises `SIGABRT` and then calls `runtime_proc.signal(SIGABRT, RP_SIGNAL_ABORT)`, which ends the process by `SIGABRT` without reading the handler, disposition or mask. It imports nothing else, so `abort()`-only commands never pull the signal dispatch export or `signal_mask`.
- `libc-bottom-half/headers/private/wasi/waffle_signal_modes.h`: the `runtime_proc.signal` mode numbers (`RP_SIGNAL_*`), shared by the signal, abort and fork sources.
- `libc-bottom-half/sources/waffle-signal-ops.c`: `pthread_sigmask`, `sigpending`, `raise`, `sigsuspend`, and `pause` over `runtime_proc.{signal,signal_mask,signal_pending,sigsuspend}` without pulling `claim_signal` or the dispatch export.
- `libc-bottom-half/sources/waffle-signal-dispatch.c`: exports `int32_t __waffle_signal_dispatch(void)` in its own archive member, anchored only when `sigaction()` or `signal()` is linked (`--gc-sections` clean).
- `libc-bottom-half/sources/waffle-signal.c`: linearizable `sigaction` (`actions[_NSIG]` + `action_set[_NSIG]` under `sigaction_lock` and `RP_SIGNAL_CRITICAL_ENTER/EXIT` with full `(actions[sig], action_set[sig])` rollback on kernel error), host-invoked `__waffle_signal_dispatch_impl` reading 24-byte `waffle_raw_siginfo` from `runtime_proc.claim_signal` and returning `RP_DISPATCH_RAN | RP_DISPATCH_SA_RESTART`, `SA_NOCLDSTOP`/`SA_NOCLDWAIT` encoding on `SIGCHLD`, `RP_SIGMASK_NO_DISPATCH` prelude/epilogue mask updates, defensive null/sentinel handler guards, fork `+1` landing checks via weak `__waffle_fork_longjmp`, and hidden `__waffle_signal_defer_{enter,exit}` hooks for heap-buffered `sendmsg`/`recvmsg` cleanup.
- `libc-bottom-half/signal/empty.c`: an empty unit, so `-lwasi-emulated-signal` keeps resolving.
- `libc-bottom-half/sources/waffle-process.c` selects the archive hooks for the command profile, including the signal path for `abort`.

The original WASI adapter in `packages/coreutils/crates/tee/src/signal.rs` passes and returns handler values as `usize`. The two sentinels cannot be called. Waffle checks that the maximum length of each static command table leaves the two highest wasm32 indices unused, before and after optimization and after Wafflify. The mixed C and Rust test in `tools/fixtures/tee-signal.{c,rs}` checks the adapter against the installed header.

`tests/fixtures/signal-guest.c`, `tests/fixtures/abort-guest.c` and the `runtimeProc` checks in `tools/program-build-tools.ts` are original Waffle code.

## Shared libc file modes

`waffle-computer/wasi-libc` (`waffle` branch, `posix-modes`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-wiring` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-bottom-half/cloudlibc/src/libc/sys/stat/stat_impl.h`: adds `to_public_stat_ext`, which fills `st_mode` permission bits, `st_uid`/`st_gid`, and (when `__WAFFLE_FILESTAT_EXT_BLOCKS` is set) `st_blocks` and `st_blksize = 4096` from Waffle's 96-byte extended filestat, and `st_rdev` when `__WAFFLE_FILESTAT_EXT_RDEV` is set. From tag `waffle-v0.4.9` (fork pull request 15) it reports `S_IFIFO` when `__WAFFLE_FILESTAT_EXT_FIFO` is set, because Preview 1 has no FIFO filetype; `headers/private/wasi/waffle_posix.h` defines the flag. The upstream conversion is unchanged.
- `libc-bottom-half/cloudlibc/src/libc/sys/stat/{fstat.c,fstatat.c}`: call the extended-filestat hook first and fall back to Preview 1's `fd_filestat_get` and `path_filestat_get` when it is absent or returns `ENOSYS`.
- `libc-bottom-half/cloudlibc/src/libc/unistd/faccessat.c`: keeps upstream `amode`/`flag` validation (`AT_EACCESS` accepted, unknown flags `EINVAL`), calls `__waffle_path_access_hook` on Preview 1 when present, and falls back to Preview 1 only when the hook is absent or returns `ENOSYS`.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c` and `libc-bottom-half/cloudlibc/src/libc/sys/stat/mkdirat.c`: add `__waffle_nocwd_openat_mode` and `__waffle_nocwd_mkdirat_mode`, which send the mode through the creation hooks. From tag `waffle-v0.4.10` (fork pull request 17) the open hook's answer is final, `ENOSYS` included, and libc calls Preview 1's `path_open` only when the hook is not linked or the open needs nothing from it. `mkdirat` still falls back to Preview 1's `path_create_directory` on `ENOSYS`.
- `libc-bottom-half/sources/posix.c`: `open` reads its mode argument for `O_CREAT` (`__wasilibc_open_nomode`, used by `fopen`, creates with `0666`), `mkdir` passes its mode, and `chmod` goes through the cwd-relative `fchmodat`; the upstream `ENOSYS` stubs for `chmod`, `fchmod` and `fchmodat` are removed.
- `libc-bottom-half/sources/at_fdcwd.c`: `openat` and `mkdirat` carry their mode, and `fchmodat` resolves `AT_FDCWD` like the other `*at` calls.
- `libc-bottom-half/CMakeLists.txt` and `libc-top-half/CMakeLists.txt`: build the new units and musl's `src/temp` sources, and stop removing `pwd.h` from the installed headers (`posix-wiring.patch` already installs `paths.h`).
- `libc-top-half/musl/include/{stdlib.h,sys/stat.h,unistd.h}`: expose `mkstemp`, `mkostemp`, `mkdtemp`, `mkstemps`, `mkostemps`, `mktemp`, `umask` and `getuid`/`geteuid`/`getgid`/`getegid` on WASI. `setuid` and the other identity setters stay hidden.
- `libc-top-half/musl/src/temp/__randname.c`: draws the six template characters from `random_get` instead of the clock and thread id, and returns zero with `errno` set when `random_get` fails.
- `libc-top-half/musl/src/temp/{mkostemps,mkdtemp,mktemp}.c`: stop retrying when `__randname` fails; `mkostemps` and `mkdtemp` restore the template and return the error, and `mktemp` empties the template as on any other failure. The 100-attempt `EEXIST` retry loop is upstream's.

Unchanged musl sources compiled from the same tree: `src/temp/{mkostemp,mkstemp,mkstemps}.c`, and the `include/pwd.h` header.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h`: the extended filestat record and the profile hook declarations. The hooks are weak in `libc.a`, so a plain link resolves none of them and imports Preview 1 alone.
- `libc-bottom-half/sources/waffle_modes.c`: `umask` through the umask hook; without it, `umask` returns `022` and changes nothing.
- `libc-bottom-half/sources/waffle_chmod.c`: `fchmod` and the cwd-free `fchmodat` through the set-mode hooks; without them they fail with `ENOSYS`.
- `libc-bottom-half/sources/waffle_identity.c`: `getuid` and friends, `getpwuid`, `getpwnam`, their `_r` variants and `getpwent` for the single virtual principal (uid and gid 1000, name `user`, home from `HOME`). The `_r` variants copy every string into the caller's buffer and return `ERANGE` when it is too small.
- Additions to `sources/waffle-fs-hooks.c`: the strong hook definitions over the `runtime_fs` [libc profile imports](host-abi.md#libc-profile-imports), including length-checked 96-byte `fd_filestat_ext`/`path_filestat_ext` and `path_access`.

`packages/waffle/tests/fixtures/posix-modes-guest.c`, its expected output and runners are original test code.

## Kernel working directory in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `kernel-cwd`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-modes` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-bottom-half/sources/getcwd.c` reads the host directory until libc publishes a local name.
- `libc-bottom-half/sources/chdir.c` selects the image route and keeps the public resolver on real fds.
- `libc-bottom-half/sources/posix.c` and `at_fdcwd.c` preserve the caller's path on kernel-relative operations.
- `libc-top-half/musl/include/unistd.h`: exposes `int fchdir(int);` on WASI.

Original Waffle additions:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h` and `libc-bottom-half/sources/waffle-fs-hooks.c`: weak hook declarations and strong definitions for `__waffle_chdir_hook`, `__waffle_fchdir_hook` and `__waffle_getcwd_hook` over `runtime_fs.{cwd_route,chdir,fchdir,getcwd}`.

## Shared libc process groups

`waffle-computer/wasi-libc` (`waffle` branch, `process-groups`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `kernel-cwd` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-top-half/musl/include/signal.h`: exposes `killpg(pid_t, int)` under `_XOPEN_SOURCE || _BSD_SOURCE || _GNU_SOURCE`.
- `libc-top-half/musl/include/unistd.h`: exposes `getpgrp`, `getpgid`, `setpgid`, `setsid` and `getsid` alongside `getpid` and `getppid`.

Original Waffle code:

- `libc-bottom-half/sources/waffle-process.c` (added by `process-descriptors.patch`): extends `kill(pid_t, int)` to route `pid == 0` and `pid < -1` through `runtime_proc.kill_group` (returning `ENOSYS` for `-1` and `ESRCH` for `INT_MIN`), dispatches fatal/handled self-group signals before returning, and adds `killpg`, `setsid`, `setpgid`, `getpgid`, `getsid` and `getpgrp` over `runtime_proc`.

`packages/waffle/tests/fixtures/process-groups-guest.c` and `packages/waffle/tests/process-groups-libc.test.ts` are original test code.

## Shared libc TTY and PTY support

`waffle-computer/wasi-libc` (`waffle` branch, `tty`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `process-groups` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-bottom-half/headers/public/__header_fcntl.h` and `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: defines `O_NOCTTY` (`0x40000000`) and passes `__WAFFLE_OFLAGS_NOCTTY` (`16`) through `__waffle_path_open_hook`. The hook's answer is final, `ENOSYS` included; libc calls Preview 1 `__wasi_path_open` only when the hook is not linked or the open needs nothing from it.
- `libc-bottom-half/headers/public/__header_sys_ioctl.h` and `libc-bottom-half/cloudlibc/src/libc/sys/ioctl/ioctl.c`: defines `struct winsize` and Linux generic TTY ioctl constants alongside WASI `FIONREAD = 1` / `FIONBIO = 2`, dispatches TTY ioctls through weak `__waffle_tty_ioctl_hook`, translates `TIOCGPTPEER` flags, and falls back to stock WASI `FIONREAD` on `ENOTTY`/`ENOSYS`.
- `libc-top-half/CMakeLists.txt` and `libc-top-half/musl/include/{pty.h,stdlib.h,unistd.h}`: installs unmodified musl `termios.h`, `sys/termios.h` and `arch/generic/bits/termios.h`, compiles unmodified musl `src/termios/{cf*,tc*}.c` and `src/unistd/ctermid.c`, exposes `openpty` and `login_tty` in `<pty.h>` (leaving `forkpty` omitted), and exposes `posix_openpt`, `grantpt`, `unlockpt`, `ptsname(_r)`, `ttyname(_r)`, `tcgetpgrp` and `tcsetpgrp`.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_tty.h`, `libc-bottom-half/sources/waffle-tty.c` and `libc-bottom-half/sources/waffle-tty-hooks.c` (plus hidden link pointers in `sources/waffle-fs-hooks.c` and `sources/waffle-process.c`): weak/strong `runtime_proc.tty_*` hooks and POSIX wrappers (`posix_openpt`, `grantpt`, `unlockpt`, `ptsname(_r)`, `ttyname(_r)`, `tcgetpgrp`, `tcsetpgrp`, `tcdrain`, `tcgetwinsize`, `tcsetwinsize`, `openpty`, `login_tty`).

## POSIX spawn and exec in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `posix-spawn-exec`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `tty` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-top-half/CMakeLists.txt`: installs musl's `<spawn.h>` and compiles musl's `execl.c`, `execle.c`, `execlp.c`, `execv.c`, `posix_spawnattr_*.c` and `posix_spawn_file_actions_*.c` (plus `posix_spawn_file_actions_addclosefrom.c`) into `libc.a`. None of these units import `runtime_proc`.
- `libc-top-half/musl/include/spawn.h`: [fork PR 29](https://github.com/waffle-computer/wasi-libc/pull/29) declares `__waffle_spawnp_with_path` for both Preview 1 profiles in `waffle-v0.4.16`. The header also adds `posix_spawn_file_actions_addclosefrom_np` under `_BSD_SOURCE || _GNU_SOURCE` and keeps scheduling attribute declarations guarded under `__wasilibc_unmodified_upstream`.
- `libc-top-half/musl/include/unistd.h`: exposes `execve`, `execv`, `execle`, `execl`, `execvp` and `execlp` while keeping `fork`, `_Fork` and `fexecve` guarded.
- `libc-top-half/musl/src/process/fdop.h`: adds `FDOP_CLOSEFROM` (`6`) and guards musl's internal `__libc_malloc`/`__libc_free` macros so wasi-libc uses `dlmalloc`.
- `libc-top-half/musl/src/process/execv.c`: reads `environ` instead of `__environ` so wasi-libc's eager environment constructor initializes it.

Original Waffle additions:

- `libc-top-half/musl/src/process/posix_spawn_file_actions_addclosefrom.c`: records `FDOP_CLOSEFROM` in musl's `fdop` action list.
- `libc-bottom-half/sources/waffle-process.c` implements `posix_spawn`, `posix_spawnp`,
  `__waffle_spawnp_with_path`, `execve` and `execvp`. The spawn calls use the same
  `runtime_proc.spawn` request with exact descriptor staging, file actions and signal
  attributes. They wait for startup through `start_status` and `poll`, release the startup
  result and reap failed children through `waitid`. For bare names, `posix_spawnp` sends the
  caller's search path and `__waffle_spawnp_with_path` sends the supplied path in the same
  `searchPath` field. This lets a caller choose a search path without changing its own
  environment. `execvp` tries each candidate in libc through `execve`.

## Opt-in fork profile in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `fork-profile`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-spawn-exec` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-bottom-half/CMakeLists.txt`: compiles `sources/waffle-fork.c` with `-fvisibility=default -fno-lto -O2 -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false` and installs `lib/wasm32-wasip1/waffle-fork.o` alongside the other opt-in startup objects.
- `libc-bottom-half/cloudlibc/src/libc/stdlib/_Exit.c`: invokes the weak `__waffle_fork_try_exit(status)` hook before `__wasi_proc_exit(status)` so child-mode `_exit`/`_Exit` calls land back in the parent instead of calling Preview 1 `proc_exit`.
- `libc-top-half/musl/include/unistd.h`: under `#elif defined(_WAFFLE_FORK_PROFILE)`, enforces `#if !defined(__wasm_exception_handling__) || !defined(__WASM_EXCEPTIONS__)`, includes `<setjmp.h>`, declares `__waffle_fork_jb[2]`, `__waffle_fork_jb_free` and `__waffle_fork(int)`, and defines the single-call `fork()` GNU statement-expression macro with `__extension__`.

Original Waffle additions:

- `libc-bottom-half/headers/private/wasi/waffle_fork.h`: weak hook declarations (strong when `__WAFFLE_FORK_HOOKS_DEFINED` is set) for `__waffle_fork_longjmp`, `__waffle_fork_try_exit` and `__waffle_fork_is_child`.
- `libc-bottom-half/sources/waffle-fork.c`: implements `__waffle_fork_jb[2]`, `__waffle_fork_jb_free`, `__waffle_fork(int landed)`, `__waffle_fork_longjmp`, `__waffle_fork_try_exit`, `__waffle_fork_is_child`, and a hidden reference to `__waffle_abort` over `runtime_proc.{fork_begin,fork_exit,fork_restore}`.
- `libc-bottom-half/sources/waffle-process.c` (added by `process-descriptors.patch`): routes child-mode `kill(pid, sig)` for `pid == 0` or `pid == getpid()` through `raise(sig)` (returning `0` for signal `0`, `EINVAL` for invalid signals, and `EPERM` for other targets), and calls weak `__waffle_fork_longjmp()` immediately when `execve` receives `+1`.

`packages/waffle/tests/fixtures/libc-fork-s2q.c`, `libc-fork-start-command.c`, `packages/waffle/tests/fork-libc.test.ts`, `packages/waffle/tests/fork-libc-browser-runner.ts` and the `forkProfile` checks in `tools/program-build-tools.ts` are original Waffle code.

## POSIX sockets in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `sockets`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `fork-profile` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-bottom-half/headers/public/__struct_sockaddr_un.h`: adds `char sun_path[108]` to `struct sockaddr_un`.
- `libc-bottom-half/headers/public/__struct_sockaddr_storage.h`: widens `struct sockaddr_storage` to 128 bytes so it holds `sockaddr_un`, `sockaddr_in`, and `sockaddr_in6`.
- `libc-bottom-half/headers/public/__header_sys_socket.h` and `libc-top-half/musl/include/sys/socket.h`: expose POSIX socket constants (`MSG_DONTWAIT`, `MSG_NOSIGNAL`, `SOL_IP`/`SOL_TCP`/`SOL_UDP`/`SOL_IPV6`, `SOMAXCONN`, `SO_*`, `PF_UNIX`/`PF_LOCAL`/`AF_LOCAL`) and prototypes (`socket`, `socketpair`, `bind`, `listen`, `connect`, `getsockname`, `getpeername`, `setsockopt`, `sendto`, `recvfrom`, `sendmsg`, `recvmsg`) under `__wasip1__` while preserving WASI `SOCK_STREAM = 6`, `SHUT_RD = 1`, `MSG_PEEK = 1`, and `MSG_WAITALL = 2`.
- `libc-bottom-half/sources/accept-wasip1.c` and `libc-bottom-half/cloudlibc/src/libc/sys/socket/{getsockopt,recv,send,shutdown}.c`: mark the Preview 1 functions `__attribute__((__weak__))` so stock links continue calling `__wasi_sock_*` directly while `waffle-sockets.o` overrides them cleanly.
- `libc-bottom-half/CMakeLists.txt`: compiles `sources/__waffle_sockets_default.c` into Preview 1 `libc.a`, compiles `sources/waffle-sockets.c` with `-fvisibility=default -fno-lto -ffunction-sections`, and installs `lib/wasm32-wasip1/waffle-sockets.o`.

Original Waffle additions:

- `libc-bottom-half/sources/__waffle_sockets_default.c`: weak `ENOSYS`/`EOPNOTSUPP` defaults in `libc.a` for the 12 non-Preview-1 POSIX socket functions so pure WASI and Wasmtime binaries emit zero `runtime_net` imports.
- `libc-bottom-half/sources/waffle-sockets.c`: opt-in `waffle-sockets.o` translating C `sockaddr_in`/`sockaddr_in6`/`sockaddr_un`, `SOCK_STREAM (6) <-> wire (1)`, `SOL_SOCKET (0x7fffffff) <-> wire (1)`, `SO_TYPE -> SOCK_STREAM (6)`, `SO_PEERCRED`, and `sendmsg`/`recvmsg` (supporting `SCM_RIGHTS` control transfers and rejecting malformed control headers or unsupported control types with `EINVAL`) over the 17 `runtime_net.*` host imports, with compile-time `_Static_assert`s covering layouts, alignment, and constants.

`packages/waffle/tests/fixtures/libc-sockets.c`, `libc-sockets-stock.c`, and `packages/waffle/tests/sockets-libc.test.ts` are original Waffle code.

## POSIX resolver and timer stubs in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `posix-net-timers`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `sockets` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl MIT). Socket headers and weak socket defaults live in `sockets`.

Adapted upstream files:

- `libc-bottom-half/CMakeLists.txt`: compiles `sources/waffle-timers.c` (`-ffunction-sections`) and `sources/waffle_netdb_stubs.c` into WASI Preview 1 `libc.a` (retiring the stub `waffle_alarm.c`) and compiles `waffle-process.c` with `-ffunction-sections`.
- `libc-bottom-half/cloudlibc/src/libc/time/clock_nanosleep.c`: calls weak `__waffle_clock_nanosleep_hook` when linked via `waffle-process.o`, falling back to Preview 1 `poll_oneoff` on stock WASI links or `ENOSYS`.
- `libc-bottom-half/cloudlibc/src/libc/unistd/sleep.c`: returns whole `rem.tv_sec` when `nanosleep` fails with `EINTR` (matching Linux glibc/musl).
- `libc-top-half/CMakeLists.txt`: stops removing `musl/include/netdb.h` from Preview 1 targets and compiles unmodified musl `musl/src/network/gai_strerror.c` and `musl/src/network/hstrerror.c` into `libc.a`.
- `libc-top-half/musl/include/netdb.h`: exposes `extern _Thread_local int h_errno` on `__wasip1__` (matching `<errno.h>`).
- `libc-top-half/musl/include/sys/time.h`: exposes `ITIMER_REAL`, `ITIMER_VIRTUAL`, `ITIMER_PROF`, `struct itimerval`, `getitimer`, and `setitimer` under `#if defined(__wasilibc_unmodified_upstream) || defined(__wasip1__)`.
- `libc-top-half/musl/include/time.h` and `signal.h`: expose `struct sigevent`, `SIGEV_*`, `TIMER_ABSTIME`, `SI_TIMER`, and `timer_create`/`timer_settime`/`timer_gettime`/`timer_getoverrun`/`timer_delete` under `__wasip1__`.
- `libc-top-half/musl/include/unistd.h`: declares `unsigned alarm(unsigned)` under `#if defined(__wasilibc_unmodified_upstream) || defined(__wasip1__)`.

Original Waffle additions:

- `libc-bottom-half/sources/waffle-timers.c`: implements `alarm`, `getitimer`, `setitimer`, `timer_create`, `timer_settime`, `timer_gettime`, `timer_getoverrun`, and `timer_delete` over `runtime_proc.{itimer_get,itimer_set,timer_create,timer_settime,timer_gettime,timer_getoverrun,timer_delete}` (`-ffunction-sections` so unused timer calls emit zero imports).
- `libc-bottom-half/sources/waffle-signal.c` and `sources/waffle-process.c`: populate `si_timerid`/`si_overrun`/`si_value.sival_int` on `SI_TIMER (-2)` and define `__waffle_clock_nanosleep_hook` over `runtime_proc.clock_nanosleep`.
- `libc-bottom-half/sources/waffle_netdb_stubs.c`: defines `_Thread_local int h_errno`, returns `EAI_SYSTEM` with `ENOSYS` from `getaddrinfo`/`getnameinfo`, makes `freeaddrinfo` a no-op, sets `h_errno = NO_RECOVERY` and returns `NULL` from `gethostbyname`/`gethostbyaddr`, and returns `NULL` from `getservbyname`/`getservbyport`. Zero host imports are added.
## UDP sockets and the musl resolver in waffle-sockets.o

`waffle-computer/wasi-libc` tag `waffle-v0.4.5` (`waffle` branch, fork pull requests 7 and 8, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `sockets` and `posix-net-timers` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13`, which vendors musl 1.2.6 (Apache-2.0 with LLVM Exception / MIT; musl MIT). Programs get it only by linking `waffle-sockets.o`; CPython does, through `packages/python/scripts/build-python.ts`.

Adapted upstream files:

- `libc-bottom-half/headers/public/__header_sys_socket.h`: `MSG_TRUNC` becomes `0x20`, the wire flag, instead of WASI's `RECV_DATA_TRUNCATED`; adds `SO_BROADCAST` (`6`).
- `libc-top-half/musl/src/network/res_msend.c`: closes descriptors with `close()` instead of `__syscall(SYS_close)` and leaves out the TCP Fast Open branch.
- `libc-top-half/musl/src/network/{lookup_ipliteral,lookup_name,getnameinfo}.c`: scoped IPv6 literals and `getnameinfo` use numeric scope ids only, so `if_nametoindex` and `if_indextoname` stay out.
- `libc-top-half/musl/src/network/freeaddrinfo.c`: uses WASI's `WEAK_LOCK`/`WEAK_UNLOCK`.
- `libc-top-half/musl/include/netdb.h`: the `const` attribute applies only to `__h_errno_location`, not to the Preview 1 `h_errno` variable.
- `libc-top-half/musl/src/include/errno.h`: under `__waffle_relocatable_object`, `errno` goes through `__errno_location()`, because `wasm-ld -r` rejects thread-local accesses to symbols the object does not define.
- `libc-top-half/CMakeLists.txt`: builds `getaddrinfo`, `freeaddrinfo`, `getnameinfo`, `gethostbyname{,2}{,_r}`, `gethostbyaddr{,_r}`, `getservbyname{,_r}`, `getservbyport{,_r}`, the `res_*`, `dn_*` and `ns_*` calls and their shared lookup, `resolv.conf` and DNS parsing helpers as one object library with `-ffunction-sections -fdata-sections`, and installs `<resolv.h>` on Preview 1.
- `libc-bottom-half/CMakeLists.txt`: links `waffle-sockets.o` with `wasm-ld -r` from `waffle-sockets.c` and the resolver objects, so a final `--gc-sections` link keeps only what the program reaches, and moves `h_errno` into `libc.a` as `waffle_h_errno.c`.
- `libc-bottom-half/sources/waffle_netdb_stubs.c`: the `EAI_SYSTEM`/`ENOSYS`/`NO_RECOVERY` stubs stay in `libc.a` for stock links but become weak, so `waffle-sockets.o`'s resolver wins in any link order.

Original Waffle additions:

- `libc-bottom-half/sources/waffle-sockets.c`: `SOCK_DGRAM` over `runtime_net.sendto` and `runtime_net.recvfrom`; `sendmsg` with `msg_name` and `recvmsg` with the source and `MSG_TRUNC` in `msg_flags`; `connect` with `AF_UNSPEC` drops a UDP association; `sendmsg` refuses a datagram larger than any UDP payload with `EMSGSIZE`.
- `libc-bottom-half/sources/waffle_h_errno.c`: the thread-local `h_errno` and `__h_errno_location()`.
- `libc-top-half/musl/src/include/netdb.h`: under `__waffle_relocatable_object`, `h_errno` goes through `__h_errno_location()`.

## Spawn scheduler flags and the pthread_atfork walk

`waffle-computer/wasi-libc` tag `waffle-v0.4.8` (`waffle` branch, fork pull request 9, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-spawn-exec` and `fork-profile` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-top-half/musl/include/spawn.h`: `POSIX_SPAWN_SETSCHEDPARAM` and `POSIX_SPAWN_SETSCHEDULER` move inside the guard that already hid `posix_spawnattr_{get,set}sched{policy,param}`. A program that tests the macros, such as CPython's `posixmodule.c`, then takes its no-scheduler branch instead of calling undeclared functions.
- `libc-top-half/musl/src/process/posix_spawnattr_setflags.c`: on Preview 1 the two scheduler bits are unknown flags and fail `EINVAL`.
- `libc-top-half/musl/src/thread/wasi-threads/pthread_atfork.c`: each pass walks the handler list from a fork-local cursor instead of moving the shared head, so a nonlocal jump out of `fork()` cannot make the next `fork()` skip newer prepare handlers. It takes `lock.h`'s `STRONG_LOCK`, a real lock on `wasm32-wasip1-threads`, from prepare to completion, even with no handler registered.

Original Waffle code changed: `libc-bottom-half/sources/waffle-process.c` rejects only `POSIX_SPAWN_SETPGROUP` and `POSIX_SPAWN_SETSID` with `ENOSYS`.

## Continuation fork in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.8` (`waffle` branch, fork pull request 10, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on the `pthread_atfork` walk against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-top-half/musl/src/thread/wasi-threads/pthread_atfork.c` and `musl/src/internal/libc.h`: musl's single `__fork_handler(int)` becomes `__fork_prepare`, which returns the newest handler it ran, `__fork_unlock`, and `__fork_complete`, which runs parent or child handlers oldest first up to that handler. The registry lock is released before any parent or child handler runs, and a handler registered during `fork()` waits for the next one.
- `libc-top-half/CMakeLists.txt`: builds `pthread_atfork` into `libc.a` on both Preview 1 targets.
- `libc-bottom-half/CMakeLists.txt`: installs `lib/<target>/waffle-continuation-fork.o`, which `wasiSysrootOutputs` in `tools/wasi-libc-install.ts` lists.
- `libc-top-half/musl/include/unistd.h`: declares `fork()` under `_WAFFLE_CONTINUATION_FORK` and rejects selecting it together with `_WAFFLE_FORK_PROFILE`.

Original Waffle addition: `libc-bottom-half/sources/waffle-continuation-fork.c` defines `fork()` over `runtime_proc.fork_reserve`, `runtime_proc.signal`'s critical-section deferral, the `wafflify.suspend` intrinsic on a zeroed, 16-byte-aligned 64 KiB static arena, and `runtime_proc.fork_resume`. The built-in Preview 1 launcher serves [both fork imports](host-abi.md#continuation-fork) for eligible single-threaded commands.

## FIFO creation in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.9` (`waffle` branch, fork pull requests 11 and 14, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `kernel-cwd` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-top-half/musl/include/sys/stat.h`: declares `mkfifo`, `mkfifoat`, `mknod` and `mknodat` on Preview 1.
- `libc-bottom-half/sources/posix.c`: `mkfifo` resolves its path as the other path calls do, from the kernel working directory when the profile is active.
- `libc-bottom-half/sources/at_fdcwd.c`: `mkfifoat`, `mknod` and `mknodat`. `mknod` is `mknodat(AT_FDCWD, ...)` as in musl; `S_IFIFO` creates a FIFO; type 0 or `S_IFREG` creates an empty regular file through `openat(O_CREAT|O_EXCL)` and `close`, so an existing entry fails `EEXIST`, as Linux creates one without opening it; a directory, device or socket type fails `EPERM`, and bits naming no type fail `EINVAL`, before the host is reached.
- `libc-bottom-half/CMakeLists.txt`: builds `sources/waffle_mkfifo.c`.

Original Waffle code:

- `libc-bottom-half/sources/waffle_mkfifo.c`: `__waffle_nocwd_mkfifoat` calls the weak `__waffle_path_mkfifo_hook` with `mode & 07777`, or fails `ENOSYS` when no hook is linked.
- `libc-bottom-half/sources/waffle-fs-hooks.c` and `headers/private/wasi/waffle_posix.h`: the hook over `runtime_fs.path_mkfifo`, so only a Waffle command link imports it.

The `fifo` case of `packages/waffle/tests/fixtures/posix-modes-guest.c`, `packages/waffle/tests/vfs-fifo-create.test.ts` and the kernel's FIFO creation (`MKFIFO_AT`, `createSpecialInodeInParent` in `vfs/engine-helpers.ts`) are original Waffle code.

## Empty pathnames in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.8` (`waffle` branch, fork pull request 13, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files: `libc-bottom-half/sources/chdir.c` (`__wasilibc_find_relpath_alloc`) and `libc-bottom-half/sources/preopens.c` (`__wasilibc_find_abspath`) fail an empty pathname with `ENOENT`. Upstream joined `""` to the working directory or turned it into a preopen's root, so `stat("")` and `open("")` named that directory, `mkdir("")` failed `EEXIST`, and `rmdir("")` removed the working directory.

## System information in shared libc

At wasi-libc revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13`, `libc-top-half/musl/src/conf/sysconf.c`
reports one CPU and `libc-top-half/musl/src/misc/uname.c` sets the release to `0.0.0`. Both now
call weak hooks so Waffle commands read the same values as [procfs](vfs.md#proc). The original
command profile in `libc-bottom-half/sources/waffle-fs-hooks.c` defines those hooks over
`runtime_fs.nprocessors` and `runtime_fs.uname_release`. The profile and the two musl callers
share the declarations in `libc-bottom-half/headers/private/wasi/waffle_posix.h`.
A plain Preview 1 link keeps the upstream answers.

## Truncate and write intent in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.10` (`waffle` branch, fork pull requests 16 and 17, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-bottom-half/sources/truncate.c`: a negative length fails `EINVAL` before the path is looked up. Under the profile, `truncate` goes to the host by path and the host's answer is final; without the hook it opens the file for writing and calls `ftruncate`, as upstream does.
- `libc-bottom-half/sources/posix.c`: `__waffle_truncate` resolves the path as the other path calls do and calls the weak `__waffle_path_truncate_hook`.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: an open with `O_WRONLY` or `O_RDWR` goes through the `path_open_mode` hook with `__WAFFLE_OFLAGS_WRITE` (32), and when the hook runs its errno is final, `ENOSYS` included. Only an open the hook is not linked for, or that needs nothing from it, uses plain Preview 1 `path_open`.

Original Waffle code:

- `libc-bottom-half/sources/waffle-fs-hooks.c` and `headers/private/wasi/waffle_posix.h`: the truncate hook over `runtime_fs.path_truncate`, the `__WAFFLE_OFLAGS_WRITE` bit, and the rule that the open and truncate hooks' answers are final.

The host side is original Waffle code: `Wasi.truncatePath` in `packages/waffle/core/wasi.ts`, the write-intent refusal in `packages/waffle/core/wasi/paths.ts`, and `stockRuntimeFs` in `tools/program-wasi-command.ts`, which serves both through Node's Preview 1. The `fifo` and `open-slash` cases of `packages/waffle/tests/fixtures/posix-modes-guest.c` compare them with Linux.

## Device numbers in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.11` (`waffle` branch, fork pull request 18, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream file:

- `libc-bottom-half/cloudlibc/src/libc/sys/stat/stat_impl.h`: `to_public_stat_ext` copies the record's `rdev` into `st_rdev` when `__WAFFLE_FILESTAT_EXT_RDEV` (16) is set, and leaves it 0 otherwise. GNU diffutils compares `st_rdev` to tell two character devices apart, so `cmp` no longer takes a terminal for `/dev/null`.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h` and `libc-bottom-half/sources/waffle-fs-hooks.c`: the 96-byte record with `rdev` at offset 88 and the `__WAFFLE_FILESTAT_EXT_RDEV` flag.

The host side is original Waffle code: the device numbers in `packages/waffle/core/filesystem.ts`, which devfs, the pseudoterminal endpoints and terminal stdio report, and the encoder in `packages/waffle/core/wasi/libc-profile.ts`. The `device-numbers` case of `packages/waffle/tests/fixtures/posix-modes-guest.c` compares them with Linux. This release's `ppoll.c` change, a pipe guess from the Preview 1 filetype, is gone since `waffle-v0.4.13`; see [Poll state in shared libc](#poll-state-in-shared-libc).

## Readdir types in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.12` (`waffle` branch, fork pull request 19, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause).

Adapted upstream file:

- `libc-bottom-half/cloudlibc/src/libc/dirent/readdir.c`: upstream copied the Preview 1 filetype into `d_type` and asserted that `DT_FIFO` equals `SOCKET_STREAM`, so a stream socket's entry read as a FIFO. The Preview 1 path now maps `SOCKET_DGRAM` and `SOCKET_STREAM` to `DT_SOCK`, and stats an entry whose type is unknown, as it already stat'd one with no inode number. Preview 1 has no FIFO filetype, so a FIFO's entry comes as unknown and takes `DT_FIFO` from the extended filestat. An entry with a known type is never stat'd. When the stat fails, an entry the host gave an inode number is still returned, as `DT_UNKNOWN`, with `errno` restored; upstream skipped it on `ENOENT` and left `ENOENT` set, or ended the listing on any other error. An entry with no inode number keeps upstream's skip on `ENOENT`, with `errno` restored. The `DT_` values are unchanged.

The host side is original Waffle code: `wasiFileTypeByte` in `packages/waffle/vfs/wasi/errno-map.ts` lists a FIFO as `UNKNOWN`, as its filestat already did, where it used `SOCKET_STREAM`. The `readdir-types` case of `packages/waffle/tests/fixtures/posix-modes-guest.c` checks a regular file, a FIFO and a bound Unix socket side by side through `readdir` and `lstat`, and prints the same lines natively on Linux.

## Vectored and positional writes

In `waffle-v0.4.14`, the Preview 1 paths under `libc-bottom-half/cloudlibc/src/libc` adapt
wasi-libc revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (cloudlibc BSD-2-Clause).
`sys/uio/writev.c` rejects counts above `IOV_MAX` before inspecting the vectors. If they contain
no bytes, it checks the descriptor type and write rights with `fd_fdstat_get`. This avoids
sending an empty message on a shut socket. For `ENOTCAPABLE`, `unistd/pwrite.c` and
`sys/uio/pwritev.c` check seek rights first so a pipe reports `ESPIPE` before a write access
error. The socket cases in `libc-socket-poll.c` compare the return value and signal count with Linux.

## Poll state in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.14` (`waffle` branch, fork pull requests 22 and 24, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause).

Adapted upstream files:

- `libc-bottom-half/headers/public/__header_poll.h` documents the two link profiles. In the command profile, `libc-bottom-half/sources/ppoll.c` requests `FD_STATE` for an entry with no directional interest. Plain links keep the upstream behavior.
- `libc-bottom-half/sources/ppoll.c`: an fd event whose `eventrwflags` carry `__WAFFLE_EVENTRWFLAGS_REVENTS` holds the descriptor's poll state in Linux's bits shifted left by 8 (see [Poll state](host-abi.md#poll-state)). `poll` copies that state into `revents`, masked to the requested events plus `POLLERR`, `POLLHUP` and `POLLNVAL` as Linux masks it, and keeps `POLLOUT` beside `POLLHUP`. An unmarked event, a stock Preview 1 host's, keeps upstream's mapping, including its rule that `POLLHUP` clears `POLLWRNORM`. The v0.4.11 guess that read an unknown Preview 1 filetype as a pipe is deleted.
- `libc-bottom-half/cloudlibc/src/libc/sys/select/pselect.c`: a descriptor in the read set is ready on `POLLRDNORM`, `POLLHUP` or `POLLERR`, and one in the write set on `POLLWRNORM` or `POLLERR`, as `POLLIN_SET` and `POLLOUT_SET` in Linux's `fs/select.c` count them; upstream read only `POLLRDNORM` and `POLLWRNORM`. The command profile validates exception-only descriptors before removing them from the wait. When no descriptors or timeout remain, the wait stays interruptible through the profile’s pause hook. This applies on every host, so under a stock host an errored descriptor is now readable and writable.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h` declares the `__WAFFLE_EVENTRWFLAGS_*` bits and optional hooks. `libc-bottom-half/sources/waffle-fs-hooks.c` supplies the poll and pause hooks together.

The host side is original Waffle code: `core/wasi/poll-state.ts` computes each event's state, `core/wasi/poll-locks.ts` marks every fd event, and `proc/tty/table.ts` sets a pseudoterminal end's state. The `poll-hangups` and `fifo-peers` cases of `packages/waffle/tests/fixtures/posix-modes-guest.c` and the pipe poll case of `packages/waffle/tests/fixtures/libc-process.c` compare the reported bits with Linux.

## Emulated mman controls in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.21` (`waffle` branch, fork pull request 41, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT).

Adapted upstream file:

- `libc-bottom-half/mman/mman.c`: implements `msync`, `madvise`, `posix_madvise`, `mlock`, and `munlock` in `libwasi-emulated-mman.a`. `msync` validates flags, alignment, and mapped ranges, returning `ENOTSUP` for writable `MAP_SHARED` file views or `MS_INVALIDATE` on shared file mappings. `madvise` validates hints and mapped ranges, zeros private anonymous mappings on `MADV_DONTNEED`, and returns `ENOTSUP` for `MADV_DONTNEED` on file-backed mappings. `posix_madvise` validates hints and mapped ranges, preserves bytes and `errno`, and returns error numbers directly. `mlock` and `munlock` return `-1` with `ENOSYS`.

## Process load

`packages/waffle/vfs/kernel/proc-load.ts` implements the exponential moving average used by
[Linux](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/kernel/sched/loadavg.c)
and its [load-average header](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/include/linux/sched/loadavg.h).
Waffle computes decay weights from the three time windows and samples process rows on its
kernel clock. It has no scheduler run queues or interrupt ticks. No Linux source was copied.
