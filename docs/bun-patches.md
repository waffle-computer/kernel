# Waffle source provenance

Waffle owns the reusable browser runtime extracted from bun-wasm. This ledger records copied or adapted implementation that ships in this repository; Bun engine, guest and application adapter provenance remains in bun-wasm. The low-level socket adapter is now Waffle-owned.

The Waffle runtime uses the MIT licence. Each program package lists the licences of its own sources and the upstream program it builds. The release records the licences of all shipped files, including linked libraries. Waffle runs GPL programs such as `@waffle-os/git-wasi` (Git, GPL-2.0-only) and `@waffle-os/diffutils` (GNU diffutils, GPL-3.0-or-later) as separate processes. The runtime never imports their source. Provenance for the extracted upstream Unix program families lives in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes).

| Source                                                                                                                                                                                                                                                                                                             | Class                 | Revision and local change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tools/wayland-sdk/build-include/sys/epoll.h`                                                                                                                                                                                                                                                                      | Adaptation            | [Private epoll declarations](#private-epoll-declarations) for client builds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `tools/wayland-sdk/` XKB recipe, pkg-config files and keyboard test                                                                                                                                                                                                                                                | Original adapter      | [Static keyboard library](#static-keyboard-library) for both WASI targets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tools/wayland-sdk/` scanner recipe, listener ABI and tests                                                                                                                                                                                                                                                        | Original adapter      | Builds the pinned clients and exercises callbacks with a test peer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tools/rust-sdk/{std,library}.patch`                                                                                                                                                                                                                                                                               | Adaptation            | [Rust Unix standard library](#rust-unix-standard-library) for Waffle commands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `tools/rust-sdk/libc.patch`                                                                                                                                                                                                                                                                                        | Adaptation            | [Rust libc bindings](#rust-libc-bindings) for the installed Waffle C ABI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `tools/rust-sdk/getrandom.patch`                                                                                                                                                                                                                                                                                   | Adaptation            | [Entropy for Unix Wasm](#entropy-for-unix-wasm) for three getrandom releases.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `tools/rust-sdk/filetime.patch`                                                                                                                                                                                                                                                                                    | Adaptation            | [Unix file timestamps](#unix-file-timestamps) for filetime 0.2.29.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tools/rust-sdk/errno.patch`                                                                                                                                                                                                                                                                                       | Adaptation            | [Errno for Unix Wasm](#errno-for-unix-wasm) for errno 0.2.8 and 0.3.14.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tools/rust-sdk/rustix.patch`                                                                                                                                                                                                                                                                                      | Adaptation            | [Rustix on libc](#rustix-on-libc) for rustix 1.1.4.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tools/rust-sdk/backtrace.patch`                                                                                                                                                                                                                                                                                   | Adaptation            | [Empty backtraces](#empty-backtraces) for backtrace 0.3.76.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tools/rust-sdk/mio.patch`                                                                                                                                                                                                                                                                                         | Adaptation            | [Mio on epoll](#mio-on-epoll) for mio 1.2.6.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `tools/rust-sdk/socket2.patch`                                                                                                                                                                                                                                                                                     | Adaptation            | [Socket2 on Waffle](#socket2-on-waffle) for socket2 0.6.7.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tools/rust-sdk/tokio.patch`                                                                                                                                                                                                                                                                                       | Adaptation            | [Tokio on Waffle](#tokio-on-waffle) for tokio 1.55.1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tools/rust-sdk/chrono.patch`                                                                                                                                                                                                                                                                                      | Adaptation            | [Chrono on Unix](#chrono-on-unix) for chrono 0.4.46.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `tools/rust-sdk/nix.patch`                                                                                                                                                                                                                                                                                         | Adaptation            | [Nix on Waffle](#nix-on-waffle) for nix 0.32.0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tools/rust-sdk/num_cpus.patch`                                                                                                                                                                                                                                                                                    | Adaptation            | [num_cpus on Waffle](#num_cpus-on-waffle) for num_cpus 1.17.0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `tools/rust-sdk/walkdir.patch`                                                                                                                                                                                                                                                                                     | Adaptation            | [Walkdir on Waffle](#walkdir-on-waffle) for walkdir 3.1.1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tools/go-sdk/library.patch`, `tools/go-sdk/tests/go-tests.patch`                                                                                                                                                                                                                                                  | Adaptation            | [Go standard library](#go-standard-library) for the kernel's file rights, and the tests of Go that WASI skips.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `tools/go-sdk/LICENSE`                                                                                                                                                                                                                                                                                             | Unchanged copy        | The license of Go 1.27.5, which the two patches are under.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tools/rust-sdk/abi/sysmacros.h`                                                                                                                                                                                                                                                                                   | Unchanged copy        | [Device number macros](#device-number-macros) for the C reference test.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tools/rust-sdk/process/src/bin/command-pre-exec.rs`                                                                                                                                                                                                                                                               | Unchanged copy        | [Rust Unix standard library](#rust-unix-standard-library), its test of closures before exec.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `tools/rust-sdk/` host crate, build scripts and probes                                                                                                                                                                                                                                                             | Original adapter      | Stage the compiler, launch Cargo, check each Clang link map and run C and Rust probes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `tooling/program/rust-sdk.tar.gz`                                                                                                                                                                                                                                                                                  | Unchanged copy        | [Packaged target validator](#packaged-target-validator): Ajv 8.20.0 and its dependencies in one file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `testing/page-runner/continuity-lock-diagnostic.ts`                                                                                                                                                                                                                                                                | Original adapter      | Waffle page-only Web Locks diagnostic. No upstream implementation copied. See [Page continuity lock observation](#page-continuity-lock-observation).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `testing/page-runner/{inspector-plist,inspector-stream,safari-observer,inspector-endpoint,inspector-endpoint-receipt,browser-observation,host-drive}.ts`                                                                                                                                                           | Original adapter      | Original owned-page diagnostic codec and protocol-reference adapters. See [Native page observation sources](#native-page-observation-sources).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `testing/page-runner/{console-observation,safari-console,playwright-observer}.ts`                                                                                                                                                                                                                                  | Original adapter      | Original ordinary-page console verdict and browser event adapters. See [Ordinary page console observation](#ordinary-page-console-observation).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `core/`, `proc/`, `interrupt/`                                                                                                                                                                                                                                                                                     | Original adapter      | Browser/WASI runtime services developed in bun-wasm through the frozen extraction revision. The current tree is TypeScript source; `dist/` is generated during `prepare` and is never tracked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `vfs/`                                                                                                                                                                                                                                                                                                             | Original adapter      | VFS engine, drivers, worker transport, and WASI adapter are original Waffle code. No upstream implementation copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `browser/net/`                                                                                                                                                                                                                                                                                                     | Original adapter      | Generic ring, HTTP framing, fetch and host transport, including the runtime-scoped loopback namespace and per-helper socket ownership. Fetch and listener policy are injected by the consumer; Bun install/cache policy is not part of Waffle.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `group/`, `link/{metadata,plan}.ts`                                                                                                                                                                                                                                                                                | Original adapter      | Memory groups, written for Engines J1 on Waffle `63ddc5d`, 2026-10-29: page-side group owner, cumulative member-page limits, fresh-growth clearing, member and group pins, `runtime_shm` imports, FUTEX watches and PIE member images. No upstream source copied. See [Memory group sources](#memory-group-sources).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `tests/fixtures/memory-group-member.c`                                                                                                                                                                                                                                                                             | Adaptation            | The Engines shared-memory design prototype `member.c` (original Engines code, 2026-10-29, not published elsewhere). Its statics, data relocation, function-pointer table, stack probe, heap churn and atomics are kept; its heap now grows through `runtime_shm.group_grow` and a page-driven command loop, including group-pin conversion, replaces the Node host script. The obsolete futex poll command is gone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Inode permission query and enforcement                                                                                                                                                                                                                                                                             | Original adapter      | The VFS permission implementation and WASI query are original Waffle code. No upstream source copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `core/memory-views.ts`                                                                                                                                                                                                                                                                                             | Original adapter      | Resizable-memory view helpers with exported TypeScript types; emitted JavaScript retains the runtime ABI's exact view identity.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `waffle-computer/wasi-libc` (`waffle` branch, `preopen-scan`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                                  | Adaptation            | The `__wasilibc_populate_preopens` scan is adapted from wasi-libc `libc-bottom-half/sources/preopens.c` at revision `1b72a152edb3` (the wasi-sdk 35 source). When `fd_prestat_get` returns `BADF`, the change probes `fd_fdstat_get` so open inherited descriptors are skipped while the first truly empty descriptor still ends the scan.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| LLVM 23.1.6 libc++abi                                                                                                                                                                                                                                                                                              | Adaptation            | The wasi-sdk 35 patch for LLVM PRs 209282 and 222747 supplies the Wasm exception personality. See [LLVM exception support](#llvm-exception-support).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `waffle-computer/wasi-libc` cwd routing                                                                                                                                                                                                                                                                            | Adaptation            | `libc-bottom-half/sources/{posix,at_fdcwd,chdir,getcwd,preopens}.c` at upstream `1b72a152edb329d7b8400d03d5db85ede3dd13ac`. A program with `waffle-process.o` leaves relative and absolute names to the kernel. A plain link keeps the preopen table current across close, duplicate and renumber.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `waffle-computer/wasi-libc` (`waffle` branch, `process-descriptors`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                           | Adaptation            | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/fcntl/fcntl.c,cloudlibc/src/libc/fcntl/openat.c,headers/public/__header_fcntl.h}` and its vendored musl `libc-top-half/{CMakeLists.txt,musl/include/unistd.h,musl/include/signal.h,musl/include/sys/wait.h}` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), and adds original Waffle units `sources/waffle-process.c`, `sources/__waffle_process_default.c`, `headers/private/wasi/waffle_process.h` and `headers/private/wasi/waffle_open.h`. Gives opted-in Preview 1 commands `__waffle_fill_stdio`, `pipe`, `dup2`, close-on-exec, `wait`, `waitpid`, `waitid`, and `posix_spawn` over `runtime_proc` while stock-WASI guests keep upstream behaviour. See [WASI Preview 1 process surface](#wasi-preview-1-process-surface).                                                                                                                             |
| `waffle-computer/wasi-libc` (`waffle` branch, `signals`): `<signal.h>`, `<unistd.h>`, `bits/signal.h`, `__typedef_sigset_t.h`, `src/include/signal.h`, `locale_impl.h`, `psignal.c`, `sigaddset.c`, `sigdelset.c`, `sigfillset.c`, libc CMake lists                                                                | Adaptation            | Adapts wasi-libc `libc-top-half/musl/{include/{signal.h,unistd.h},arch/wasm32/bits/signal.h,src/include/signal.h,src/internal/locale_impl.h,src/signal/{psignal,sigaddset,sigdelset,sigfillset}.c}`, `libc-bottom-half/headers/public/__typedef_sigset_t.h` and the `libc-bottom-half`, `libc-bottom-half/signal` and `libc-top-half` CMake lists at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0). Defines `SIG_IGN` and `SIG_ERR` as constant handler values in `<signal.h>`. Declares the POSIX signal calls (including `sigsuspend` and `pause`) without `_WASI_EMULATED_SIGNAL`, uses musl's `sigset_t`, and builds musl's signal sources into `libc.a`, with the set helpers reserving only signals 32 and 33. See [POSIX signals in the shared libc](#posix-signals-in-the-shared-libc).                                                                                                                                        |
| `waffle-computer/wasi-libc` (`waffle` branch, `signals`): `libc-bottom-half/sources/abort.c`, `cloudlibc/src/libc/{unistd/write.c,sys/uio/writev.c}`                                                                                                                                                               | Adaptation            | wasi-libc `sources/abort.c` at `1b72a152edb3`, which only traps, now first calls a weak `__waffle_abort` hook (the original `waffle-abort.c` adapter below); `write`/`writev` invoke weak `__waffle_fork_check_pipe_landing(EPIPE)` on broken-pipe writes in Phase 1 fork child mode. Host imports own all signal handler dispatch; `read`/`readv`/`ioctl` keep upstream behaviour with zero C-side dispatch hooks. See [POSIX signals in the shared libc](#posix-signals-in-the-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `waffle-computer/wasi-libc` (`waffle` branch, `signals`): `libc-bottom-half/sources/{waffle-abort.c,waffle-signal-ops.c,waffle-signal-dispatch.s,waffle-signal.c}`, `libc-bottom-half/headers/private/wasi/waffle_signal_modes.h`, `libc-bottom-half/signal/empty.c`, `libc-bottom-half/sources/waffle-fs-hooks.c` | Original adapter      | Split archive members over `runtime_proc.{signal,signal_mask,signal_pending,claim_signal,sigsuspend}`: `waffle-abort.c` (`__waffle_abort`: `RAISE` then `ABORT`), the shared `RP_SIGNAL_*` mode header, `waffle-signal-ops.c` (`pthread_sigmask`, `sigpending`, `raise`, `sigsuspend`, `pause`), `waffle-signal-dispatch.s` (exported `__waffle_signal_dispatch() -> i32` pulled only when `sigaction`/`signal` is linked), and `waffle-signal.c` (linearizable `sigaction` table under `sigaction_lock` + critical-section guards, `claim_signal` prelude, `SA_RESETHAND`/`SA_SIGINFO`/`SA_RESTART`/`SA_NOCLD*`, deferred socket buffer cleanup hooks), plus the empty `libwasi-emulated-signal.a` and command-startup abort anchor. No upstream implementation copied. See [POSIX signals in the shared libc](#posix-signals-in-the-shared-libc).                                                                                                          |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-wiring`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                                  | Adaptation            | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/fcntl/{fcntl.c,openat.c}}` and its vendored musl `libc-top-half/{CMakeLists.txt,musl/include/{grp.h,time.h,unistd.h},musl/src/misc/syslog.c,musl/src/time/__tz.c}` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), and adds original Waffle units `sources/waffle_group.c`, `sources/waffle_chown.c`, `sources/flock.c`, `sources/__waffle_locks_default.c`, `sources/waffle-locks.c` and `headers/private/wasi/waffle_locks.h`. Accepts Linux's access mode 0 as read, routes `fcntl` record locks and `flock` to Waffle's kernel through the opt-in `waffle-locks.o`, and gives Preview 1 programs `paths.h`, `syslog.h`, `tzset`, a minimal `grp.h` lookup stub, and a `chown` family that keeps the owner a file has. See [WASI Preview 1 POSIX wiring](#wasi-preview-1-posix-wiring).                                                                     |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-modes`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                                   | Adaptation            | Adapts wasi-libc `libc-bottom-half` stat, access (`faccessat.c`), open, mkdir and command-startup sources and musl `include/{stdlib.h,sys/stat.h,unistd.h}` and `src/temp/{__randname,mkdtemp,mkostemps,mktemp}.c` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), compiles musl's unmodified `src/temp` sources and installs its unmodified `pwd.h`, and adds original Waffle units for the profile hooks, umask, chmod and the virtual principal. See [Shared libc file modes](#shared-libc-file-modes).                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `waffle-computer/wasi-libc` (`waffle` branch, `kernel-cwd`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                                    | Adaptation            | Adapts wasi-libc `libc-bottom-half/{sources/waffle-fs-hooks.c,headers/private/wasi/waffle_posix.h,sources/{chdir.c,getcwd.c,posix.c}}` and musl `libc-top-half/musl/include/unistd.h` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0). Exposes `fchdir`, routes `chdir`, `fchdir`, `getcwd`, and `posix.c` relative lookups (when a `/` preopen is present) through `AT_FDCWD` to Waffle's inode-pinned kernel working directory via weak `runtime_fs` profile hooks, keeps public `__wasilibc_find_relpath(_alloc)` returning real preopen descriptors (`>= 0`), and preserves scoped-preopen and stock Preview 1 fallbacks. See [Kernel working directory in shared libc](#kernel-working-directory-in-shared-libc).                                                                                                                                                                                                                |
| `waffle-computer/wasi-libc` (`waffle` branch, `process-groups`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                                | Adaptation            | Adapts musl `include/{signal.h,unistd.h}` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0) to declare `killpg`, `getpgrp`, `getpgid`, `setpgid`, `setsid` and `getsid`, and extends original Waffle unit `libc-bottom-half/sources/waffle-process.c` with group `kill`, `killpg`, and process-group/session wrappers over `runtime_proc`. See [Shared libc process groups](#shared-libc-process-groups).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `waffle-computer/wasi-libc` (`waffle` branch, `tty`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                                           | Adaptation            | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/{fcntl/openat.c,sys/ioctl/ioctl.c},headers/public/{__header_fcntl.h,__header_sys_ioctl.h}}` and vendored musl `libc-top-half/{CMakeLists.txt,musl/include/{pty.h,stdlib.h,unistd.h}}` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), builds unmodified musl `src/termios` and `ctermid.c` units, installs unmodified musl `termios.h`, `sys/termios.h` and `bits/termios.h`, and adds original Waffle units `sources/waffle-tty.c`, `sources/waffle-tty-hooks.c` and `headers/private/wasi/waffle_tty.h`. See [Shared libc TTY and PTY support](#shared-libc-tty-and-pty-support).                                                                                                                                                                                                                                                                            |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-spawn-exec`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                              | Adaptation            | Adapts wasi-libc and vendored musl files under `libc-top-half/{CMakeLists.txt,musl/include/{spawn.h,unistd.h},musl/src/process/{fdop.h,execv.c}}` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), compiles musl's `posix_spawnattr_*`, `posix_spawn_file_actions_*`, `execl`, `execle`, `execlp` and `execv` sources plus an original `posix_spawn_file_actions_addclosefrom.c` into `libc.a`, and links the original Waffle source `libc-bottom-half/sources/waffle-process.c` into `waffle-process.o` for `posix_spawn`, `posix_spawnp`, `__waffle_spawnp_with_path`, `execve` and `execvp` over `runtime_proc`. See [POSIX spawn and exec in shared libc](#posix-spawn-and-exec-in-shared-libc).                                                                                                                                                                                                                                  |
| `waffle-computer/wasi-libc` (`waffle` branch, `fork-profile`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                                  | Adaptation            | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/stdlib/_Exit.c}` and vendored musl `libc-top-half/musl/include/unistd.h` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), extends original Waffle `sources/waffle-process.c` (`execve`, child-mode `kill`), and adds original Waffle units `headers/private/wasi/waffle_fork.h` and `sources/waffle-fork.c` (`waffle-fork.o`). Provides the opt-in `-D_WAFFLE_FORK_PROFILE` `fork()` macro and Phase 1 child-mode landing over `runtime_proc.{fork_begin,fork_exit,fork_restore}` without adding imports to non-fork builds. See [Opt-in fork profile in shared libc](#opt-in-fork-profile-in-shared-libc).                                                                                                                                                                                                                                                     |
| `waffle-computer/wasi-libc` (`waffle` branch, `sockets`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                                       | Adaptation            | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,headers/public/{__header_sys_socket.h,__struct_sockaddr_storage.h,__struct_sockaddr_un.h},cloudlibc/src/libc/sys/socket/{getsockopt,recv,send,shutdown}.c,sources/accept-wasip1.c}` and vendored musl `libc-top-half/musl/include/sys/socket.h` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), and adds original Waffle units `sources/__waffle_sockets_default.c` and `sources/waffle-sockets.c` (`waffle-sockets.o`, compiled with `-ffunction-sections`). Exposes POSIX socket declarations, 108-byte `sockaddr_un.sun_path`, 128-byte `sockaddr_storage`, and opt-in `runtime_net.*` wrappers while stock links keep weak defaults and zero `runtime_net` imports. See [POSIX sockets in shared libc](#posix-sockets-in-shared-libc).                                                                                                                                        |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-net-timers`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                              | Adaptation            | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/{time/clock_nanosleep.c,unistd/sleep.c}}` and vendored musl `libc-top-half/{CMakeLists.txt,musl/include/{netdb.h,signal.h,sys/time.h,time.h,unistd.h}}` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), builds unmodified musl `src/network/{gai_strerror,hstrerror}.c`, and adds original Waffle units `sources/waffle-timers.c` and `sources/waffle_netdb_stubs.c` (plus `SI_TIMER` metadata in `waffle-signal.c` and weak `__waffle_clock_nanosleep_hook` in `waffle-process.c`). Exposes `<netdb.h>`, `EAI_SYSTEM`/`NO_RECOVERY` resolver stubs, real `alarm`/`getitimer`/`setitimer`/`timer_*` over `runtime_proc`, and opt-in interruptible `clock_nanosleep`/`nanosleep`/`sleep`/`usleep` while stock WASI links keep zero `runtime_proc` imports. See [POSIX resolver and timer stubs in shared libc](#posix-resolver-and-timer-stubs-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.5`: UDP sockets and the musl resolver in `waffle-sockets.o`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                        | Adaptation            | Adapts musl 1.2.6 `libc-top-half/musl/src/network/{freeaddrinfo,getnameinfo,lookup_ipliteral,lookup_name,res_msend}.c`, `musl/include/netdb.h`, `musl/src/include/errno.h`, wasi-libc `libc-bottom-half/headers/public/__header_sys_socket.h` and both `CMakeLists.txt` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac`, compiles 29 unmodified-or-ported musl resolver sources into a relocatable `waffle-sockets.o`, and adds original `sources/waffle_h_errno.c` and `musl/src/include/netdb.h`. CPython (`waffle-computer/build-recipes`) is the first program family that links it. See [UDP sockets and the musl resolver in waffle-sockets.o](#udp-sockets-and-the-musl-resolver-in-waffle-socketso).                                                                                                                                                                                                                                          |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.8`: spawn scheduler flags and the `pthread_atfork` walk; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                            | Adaptation            | Adapts musl `libc-top-half/musl/include/spawn.h`, `musl/src/process/posix_spawnattr_setflags.c` and `musl/src/thread/wasi-threads/pthread_atfork.c` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), and changes original Waffle `sources/waffle-process.c`. `<spawn.h>` defines the scheduler flags only with their calls, which it hides, and the `pthread_atfork` passes walk a fork-local cursor. See [Spawn scheduler flags and the pthread_atfork walk](#spawn-scheduler-flags-and-the-pthread_atfork-walk).                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.38`: continuation `fork()` in `waffle-continuation-fork.o`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                         | Adaptation            | Adapts wasi-libc `libc-bottom-half/CMakeLists.txt`, `libc-top-half/CMakeLists.txt` and musl `musl/include/unistd.h`, `musl/src/internal/libc.h` and `musl/src/thread/wasi-threads/pthread_atfork.c` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), and adds original Waffle `sources/waffle-continuation-fork.c`. Builds `pthread_atfork` into `libc.a` and installs the opt-in continuation `fork()` object. See [Continuation fork in shared libc](#continuation-fork-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.9`: `mkfifo` and `mknod`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                           | Adaptation            | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,sources/at_fdcwd.c,sources/posix.c}` and musl `musl/include/sys/stat.h` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0), extends original Waffle `sources/waffle-fs-hooks.c` and `headers/private/wasi/waffle_posix.h`, and adds original Waffle `sources/waffle_mkfifo.c`. Creates FIFOs over `runtime_fs.path_mkfifo`, and `mknod` of type 0 or `S_IFREG` creates a regular file. See [FIFO creation in shared libc](#fifo-creation-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.8`: empty pathnames; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                | Adaptation            | Adapts wasi-libc `libc-bottom-half/sources/{chdir.c,preopens.c}` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0) so an empty pathname fails `ENOENT`. See [Empty pathnames in shared libc](#empty-pathnames-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.10`: `truncate` by path; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                            | Adaptation            | Adapts wasi-libc `libc-bottom-half/sources/{posix.c,truncate.c}` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0) and extends original Waffle `sources/waffle-fs-hooks.c` and `headers/private/wasi/waffle_posix.h`. `truncate` sets the size over `runtime_fs.path_truncate` without opening the file. See [Truncate and write intent in shared libc](#truncate-and-write-intent-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `waffle-computer/wasi-libc` (`waffle` branch, system information)                                                                                                                                                                                                                                                  | Adaptation            | Adapts musl `src/conf/sysconf.c` and `src/misc/uname.c` at wasi-libc `1b72a152edb329d7b8400d03d5db85ede3dd13ac` to query the kernel. See [System information in shared libc](#system-information-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.10`: open write intent; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                             | Adaptation            | Adapts cloudlibc `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0) and extends original Waffle `headers/private/wasi/waffle_posix.h`. An open for writing tells the host through `runtime_fs.path_open_mode`, which refuses a directory with `EISDIR`. See [Truncate and write intent in shared libc](#truncate-and-write-intent-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.11`: device numbers; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                | Adaptation            | Adapts cloudlibc `libc-bottom-half/cloudlibc/src/libc/sys/stat/stat_impl.h` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0) and extends original Waffle `sources/waffle-fs-hooks.c` and `headers/private/wasi/waffle_posix.h`. `stat` reports a character device's `st_rdev` from the 96-byte extended filestat. See [Device numbers in shared libc](#device-numbers-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.12`: readdir types; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                 | Adaptation            | Adapts cloudlibc `libc-bottom-half/cloudlibc/src/libc/dirent/readdir.c` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0). `readdir` reports a socket as `DT_SOCK` and stats an entry of unknown type, so a FIFO reads `DT_FIFO`; a failed stat returns the entry as `DT_UNKNOWN` with `errno` restored. See [Readdir types in shared libc](#readdir-types-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `waffle-computer/wasi-libc` (`waffle-v0.4.14`, vectored and positional writes)                                                                                                                                                                                                                                     | Adaptation            | Cloudlibc `sys/uio/writev.c`, `sys/uio/pwritev.c` and `unistd/pwrite.c` at `1b72a152edb329d7b8400d03d5db85ede3dd13ac` preserve Linux empty writes and error ordering. See [Vectored and positional writes](#vectored-and-positional-writes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.38`: poll state; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                    | Adaptation            | Adapts wasi-libc `libc-bottom-half/sources/ppoll.c` and cloudlibc `libc-bottom-half/cloudlibc/src/libc/sys/select/pselect.c` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0) and extends original Waffle `headers/private/wasi/waffle_posix.h`. `poll` reports the Linux poll state Waffle marks on each fd event, and `select` counts a hangup or an error as Linux's `select` does. See [Poll state in shared libc](#poll-state-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.38`: emulated `mman`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                               | Adaptation            | Adapts wasi-libc `libc-bottom-half/mman/mman.c` at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (wasi-sdk 35.0). `MAP_SHARED` asks the kernel through `runtime_fs.mmap_shared`, and `mremap`, `msync`, `madvise`, `posix_madvise`, `mlock` and `munlock` are new in `libwasi-emulated-mman.a`. Adds original Waffle `shared.h` and `unmap.h`. See [Emulated mman controls in shared libc](#emulated-mman-controls-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.38`: named semaphores; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                              | Adaptation            | Adapts musl's `sem_open.c` and `sem_unlink.c` and the four calls that act on a semaphore, from wasi-libc revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac`. See [Named semaphores in shared libc](#named-semaphores-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `waffle-computer/wasi-libc` (`waffle-v0.4.38`, pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                                                 | Adaptation            | Defers handlers across libc locks in wasi-libc, musl and dlmalloc. See [Signal delivery across libc locks](#signal-delivery-across-libc-locks).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `waffle-computer/wasi-libc` (`waffle-v0.4.33`)                                                                                                                                                                                                                                                                     | Adaptation            | Exposes musl's load averages and adds guest loopback and nice queries. See [Load averages, interfaces and nice values](#load-averages-interfaces-and-nice-values).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `waffle-computer/wasi-libc` (start records, `system`, `<sys/inotify.h>`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                                                                                                                                                                       | Adaptation            | Adapts musl `src/{conf/sysconf.c,misc/uname.c,process/system.c,string/stpcpy.c,thread/common/__timedwait.c}`, cloudlibc `fcntl/openat.c` and wasi-libc `libc-bottom-half/sources/isatty.c` at `1b72a152edb329d7b8400d03d5db85ede3dd13ac`, and installs musl's `<sys/inotify.h>`. See [Start records and Linux answers in shared libc](#start-records-and-linux-answers-in-shared-libc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `waffle-computer/wasi-libc` (`waffle-v0.4.38`)                                                                                                                                                                                                                                                                     | Adaptation            | Adapts dlmalloc, musl, cloudlibc and the wasi-libc build. See [Threaded calls, descriptor lists and text conversion](#threaded-calls-descriptor-lists-and-text-conversion).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tools/linked-artifacts.ts`                                                                                                                                                                                                                                                                                        | Original adapter      | Checks linked imports and profile requirements. See [WASI Preview 1 command cwd routing](#wasi-preview-1-command-cwd-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `tools/program-build-tools.ts`                                                                                                                                                                                                                                                                                     | Original adapter      | WASI build/verifier helper extracted from bash-web `9ef027d7` scripts `wasi-build.ts` and `verify-wasi-guests.ts`. Waffle adds verified optimization and bounded final-program name stripping with original optimizer/derivation adapters; no external Wasm parser is copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `packages/waffle-relay/server/vendor/web-transport-proto/`                                                                                                                                                                                                                                                         | Adaptation            | moq-dev/web-transport revision `8c43c0165d9a0af53f1e5cb3d82320dc32f5ef16`, `rs/web-transport-proto` (crates.io `web-transport-proto` 0.7.0, MIT). Local change: `ConnectRequest` carries the raw `:path` (kept by the decoder, sent by the encoder when set). See [WebTransport CONNECT path](#webtransport-connect-path).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `packages/waffle-relay/server/src/head.rs`                                                                                                                                                                                                                                                                         | Adaptation            | The head terminator scan `ends` ports `is_complete_fast` from hyperium/hyper `src/proto/h1/role.rs` at revision `55247767429fb29753f724b467869aa6203db532` (crates.io `hyper` 1.13.0, MIT), so the relay's head reader parses when Hyper would. The reader and replay are original. See [Relay request head reader](#relay-request-head-reader).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `packages/waffle-relay/server/src/webtransport/`, `server/src/stream.rs`                                                                                                                                                                                                                                           | Original adapter      | The native relay's WebTransport carrier and shared stream core, written against the public APIs of `web-transport-quinn` 0.14.0 and quinn 0.11. No upstream implementation is copied. See [WebTransport CONNECT path](#webtransport-connect-path).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `browser/gpu/upstream/{webgpu.yml,webgpu.h,LICENSE}`                                                                                                                                                                                                                                                               | Unchanged copy        | webgpu-native/webgpu-headers `webgpu.yml`, `webgpu.h` and root `LICENSE` at `a1dc77409bb2b8bd80540cbf4b8db219e123e909`, BSD-3-Clause. Exact hashes are checked by the generator.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `browser/gpu/generated/tables.ts`, `tests/fixtures/gpu/waffle_gpu_stream.h`                                                                                                                                                                                                                                        | Mechanical derivation | Selected C signatures, descriptor order and numeric enums from the same pinned YAML. Original Waffle opcodes, wire alignment, named lowering metadata and C writer helpers are added explicitly.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `browser/gpu/stream.json`, `tooling/gpu-stream*.ts`, `tests/gpu-stream.test.ts`, `tests/fixtures/gpu/{expected,enums,scene-expected}.json`                                                                                                                                                                         | Original adapter      | Explicit triangle, scene, compute, bundle, query and copy/draw-state selection, C-to-browser policy, schema tooling and independent expected bytes. No browser implementation or WebGPU IDL enum list copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `browser/gpu/{codec,lowering,replay}.ts`, `tests/gpu-scene-*`, `tests/fixtures/gpu/scene-*.ts`                                                                                                                                                                                                                     | Original adapter      | Creation, byte-span uploads, resource unions, explicit layouts, indexed bindings, copy/draw-state and depth/stencil controls against the pinned C schema and browser API. No upstream replay implementation copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `browser/gpu/{buffers,payload,metadata}.ts`, `browser/display/{open.ts,generated/graphics-layout.ts}`, `tests/gpu-async-*`                                                                                                                                                                                         | Original adapter      | Native mapping epochs, fixed payload ownership, checked C output projection, direct UTF-8 encoding and async controls. No upstream runtime implementation was copied. Geometry constants are generated from original Waffle selection metadata.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `browser/display/{service-readers,service-protocol}.ts`, `browser/gpu/{access,command-reader}.ts`                                                                                                                                                                                                                  | Original adapter      | Exact-service counted admission and queued grant retirement. Original Waffle lifecycle code; no upstream implementation copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `browser/gpu/method-coverage.json`                                                                                                                                                                                                                                                                                 | Mechanical derivation | Individual object method and global function names from the pinned webgpu-headers YAML above, BSD-3-Clause. Coverage categories, pending slices, reasons and selected-call metadata are original Waffle policy; no method implementations copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tests/page-runner/framework-dom-page.ts`                                                                                                                                                                                                                                                                          | Adapted control       | Synthetic viewport CSS/event fixture based on the exact `@vitest/browser` 5.0.2 distribution. It preserves iframe-only completion matching to expose the concurrency limit and uses the synchronous snapshot reporting contract, not an installed framework replacement. See [Framework operation controls](#framework-operation-controls).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `testing/page-runner/framework-trace-page.ts`                                                                                                                                                                                                                                                                      | Original adapter      | Captured native Vitest cleanup-channel observation and finite evidence ownership. No upstream message handler, cleanup implementation, or RPC expression copied. See [Framework tester trace observer](#framework-tester-trace-observer).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `tools/ci-release-download.ts`, `tools/ci-bootstrap-tools.ts`, CI download actions                                                                                                                                                                                                                                 | Adapted code          | bun-wasm at `1bf9291451587b9b36786513dba817e855d470cb` and `b753bcd1fa4aff3089c304286c248a3da8a6e1e6`. Node-compatible API downloads and tool bootstrap, adapted to Waffle paths, inventory-based saves and Cargo input keys. See [CI release downloads](#ci-release-downloads).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `tools/ci-release-cache.ts`, Wasmtime action, CI coverage tests                                                                                                                                                                                                                                                    | Original adapter      | Waffle-owned complete-asset inventory, pinned Wasmtime setup, and CI download guards. No external implementation copied. See [CI release downloads](#ci-release-downloads).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| WIT experiment (historical)                                                                                                                                                                                                                                                                                        | Adaptation            | Microsoft vscode-wasm `wasm-component-model/src/browser/ril.ts` at `7585d3902cad4948f2f8852006d3714b2a9afb1f`, MIT. Defer the connection imports until their factories are called so the browser entry can initialize. See [WIT surface experiment](#wit-surface-experiment).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `kernel/page/own/network/name-lookup.ts`, `browser/net/lookup/address-order.ts`, `browser/net/lookup/inet-text.ts`, `browser/net/lookup/dns-send.ts`, `nameQuery` and `parsedAnswers` in `browser/net/dns-message.ts`                                                                                              | Adaptation            | Ports of musl 1.2.6 `src/network/lookup_name.c` (`__lookup_name`, `name_from_hosts`, `name_from_dns`, `dns_parse_callback` and the destination sort), `res_msend.c` (the retry loop of `__res_msend_rc`), `lookup_ipliteral.c`, `dns_parse.c`, `res_mkquery.c`, `inet_aton.c`, `inet_pton.c` and `inet_ntop.c`, as vendored by wasi-libc at `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (MIT) with the `waffle-computer/wasi-libc` `waffle-v0.4.5` change to `lookup_ipliteral.c`, rewritten in TypeScript. See [Runtime name lookup](#runtime-name-lookup).                                                                                                                                                                                                                                                                                                                                                                                                  |
| `packages/waffle/tests/pthread-conformance/vendor/open-posix/`                                                                                                                                                                                                                                                     | Adaptation            | Open POSIX Test Suite programs for `pthread_kill`, `pthread_cancel` and their state calls, and for named semaphores, from `waffle-computer/wasi-libc` `test/open-posix-test-suite` at revision `7275bde73b137c1f1b52ad843dd88b528e2b5f2a`, under GPL-2.0, with its `COPYING`. Test inputs only; never in the published package. See [Open POSIX tests](#open-posix-tests).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## Private epoll declarations

The client build takes `EPOLL_CLOEXEC` and the two create declarations from [musl in wasi-libc](https://github.com/waffle-computer/wasi-libc/blob/35a454cc0a3197cac8f56974b337151f0d1dc2bb/libc-top-half/musl/include/sys/epoll.h). Wayland and Weston compile server helpers in the same files as their client helpers. The private header lets the compiler parse those functions. The Wasm linker discards them, and the SDK checks the link map and imports.

## Static keyboard library

The SDK builds [libxkbcommon's core sources](https://github.com/xkbcommon/libxkbcommon/blob/410800e7f09200cdc31dd7416628d71eba807c01/meson.build#L404-L447) unchanged, including the generated `src/xkbcomp/parser.c`. A private `config.h` selects the Waffle sysroot's C library features. The test takes the addresses of the functions listed in [xkbcommon-dl's two binding tables](https://github.com/rust-windowing/xkbcommon-dl/blob/631fcaac6bb5607585527d8e89ddfc26fa8ec285/src/lib.rs#L188-L302) to check static resolution without a dynamic loader.

## Rust Unix standard library

The SDK applies `tools/rust-sdk/std.patch` to [Rust 574ff7d98, library](https://github.com/rust-lang/rust/tree/574ff7d98bd6d037e5236a8453029173b32631fd/library), the rust-src component for nightly-2026-09-15. The changes in `std/src/os` and `std/src/sys` select Unix file descriptors, raw paths, metadata, clocks, entropy and the private Wasm synchronization primitives. Waffle reuses the Fuchsia metadata accessors in `std/src/os/fuchsia/fs.rs`, which read flat libc timestamp fields. `std/src/sys/fs/unix.rs` takes its default Unix path for access and modification times. Startup fills vacant standard descriptors through libc even when the child has no filesystem preopen. A command without a closure uses the libc spawn path. In `library/std/src/sys/process/unix/unix.rs`, such a command with an explicit environment passes its captured PATH to `__waffle_spawnp_with_path`. An absent PATH selects the libc default. An empty value searches the child working directory. The parent environment stays unchanged.

A command with a `pre_exec` closure takes upstream's fork path in a program with threads. libc's `__waffle_fork_call` starts the child in a function instead of returning twice, so the block that upstream runs when `fork` returns zero is now `run_child`. Only the generic `CommandExt::pre_exec` in `std/src/os/unix/process.rs` names the libc function. It is compiled in the crate that calls it, so other programs link neither the function nor the fork path. The child then calls `execvp`, as upstream does. In programs without threads, spawning a command with a closure gives `Unsupported`. `uid`, `gid`, `groups` and `chroot` give it in every program.

`tools/rust-sdk/process/src/bin/command-pre-exec.rs` is an unchanged copy of [Rust's test](https://github.com/rust-lang/rust/blob/574ff7d98bd6d037e5236a8453029173b32631fd/tests/ui/command/command-pre-exec.rs) at the same revision, under MIT or Apache-2.0.

For shared memory, `library/std/src/sys/thread_local/mod.rs` selects Rust's Unix pthread key and destructor guard. The generic Wasm guard skips destructors when a pthread returns. Both C and Rust threads now run Rust TLS cleanup on normal exit. In `library/std/src/sys/thread/unix.rs`, Waffle uses a 1 MiB default stack and takes the number of processors from `sysconf`. Without shared memory it reports one.

The changes in `unwind` and `backtrace` select Wasm panic handling without native stack unwinding. `library.patch` pins the SDK libc in the private library workspace manifest and lock. The application workspace keeps its own dependency resolution.

## Rust libc bindings

The SDK stages [rust-lang/libc 0.2.191](https://github.com/rust-lang/libc/tree/ccc2ff4aaab962f7fde7b8edda7379c045b1ca12) with `cargo vendor --locked`. The registry checksum lives in `tools/rust-sdk/libc-source/Cargo.lock`. This lets std and commands that require `^0.2.191` use the same patched crate. The pinned rust-src includes 0.2.189.

`tools/rust-sdk/libc.patch` factors common declarations from `src/wasi/mod.rs` and `src/wasi/p2.rs` into `src/new/common`. Waffle-specific declarations in `src/new/waffle` follow the installed C headers, including the signal handler constants, open flags, variadic calls and opaque spawn storage. The C implementation still owns all host calls.

Waffle declares `stat` in `src/new/waffle/fs.rs` with the flat `st_atime`, `st_mtime`, `st_ctime` and `*_nsec` fields that libc uses on Linux. C stores each time in a `struct timespec` (`st_atim.tv_sec`, `st_atim.tv_nsec`), so the offsets, widths and padding stay the same. WASI keeps the upstream struct with nested fields in `src/wasi/mod.rs`. The ABI probe compares every public field with its C member on both profiles.

`dirent` in `src/new/common/wasi_libc.rs` has a `d_name` of 256 bytes on Waffle, as its C library does. WASI keeps the empty array that stands for C's flexible member.

The shared module includes the `sysconf` keys and file advice constants. Waffle adds principal and group lookups, unnamed semaphores, system identification, process calls and filesystem bindings. The ABI probe compares prototypes against both installed header sets. With [Waffle libc 0.4.25](https://github.com/waffle-computer/wasi-libc/tree/bdb12702e3ed58bf59914b63a56aa5a22ec3e2ac), it also compares C and Rust function addresses, constants, and layouts for `getgroups`, `getlogin`, `getlogin_r`, `cmsghdr`/`CMSG_*`/`SCM_RIGHTS`/`SO_PEERCRED`, `memfd_create`, `F_GET_SEALS`/`F_ADD_SEALS`, `shm_open`/`shm_unlink`, `PIPE_BUF`, `TIOCSCTTY`, `id_t`/`idtype_t`/`P_*`/`CLD_*`/`waitid`/`siginfo_t::si_{pid,uid,status}`, `ppoll`, `mkostemp`, `gettid`, and `mmap`/`munmap`/`mprotect`/`msync`/`madvise`/`posix_madvise`/`mlock`/`munlock` (`MS_*`, `MADV_*`, `POSIX_MADV_*`). Both profiles report one group with ID 1000 and the login name `user`. With [Waffle libc 0.4.28](https://github.com/waffle-computer/wasi-libc/tree/181ccf73a49db6114074b711c67a7dd2c3fa6cef), it also compares `O_PATH`, `statfs`/`fstatfs` and the filesystem magics, `sysinfo`, `getrandom`/`GRND_*`, the `mount` calls with `MS_*`/`MNT_*`, `SIGRTMIN`/`SIGRTMAX`, `sigval`/`SI_*`/`si_value`, the `sigwait` family, `syscall`, and the pseudoterminal calls with `TIOCGPTN`, `TIOCSPTLCK` and `TIOCGPTLCK`. With [Waffle libc 0.4.29](https://github.com/waffle-computer/wasi-libc/tree/fbce162c0a2bdf9e49fa2ae509133925e0d15012), it also compares `getrlimit`, `setrlimit`, `prlimit` and the `RLIMIT_*` and `RLIM_SAVED_*` constants, the `sched_*` calls with `sched_param` and the `SCHED_*` policies, the `pthread_*` scheduling calls and attributes, including contention scope and `pthread_getconcurrency`/`pthread_setconcurrency`, `memalign`, and `popen`/`pclose` with the calls that read and write their stream. `sigqueue` is a Rust wrapper because C passes `union sigval` by reference on wasm32. Both `statvfs` calls report the mounted filesystem.

The SDK's `src/new/waffle/terminal.rs` exposes the terminal API from [Waffle libc 0.4.17](https://github.com/waffle-computer/wasi-libc/tree/5dfbf82247a5ab6d2428806e1390fb716061601a/libc-top-half/musl). Its types and constants follow `include/termios.h` and `arch/generic/bits/termios.h`. The terminal name, foreground process group and pseudoterminal calls follow `include/unistd.h` and `include/pty.h`. The ABI probe checks both installed profiles and sends a carriage return through a pseudoterminal in raw mode.

`src/new/common/wasi_pthread.rs` takes the mutex, condition variable and attribute declarations out of `src/wasi/mod.rs`, so WASI and Waffle share one copy. The opaque types hold C's `int` array instead of pointers, which makes them `Send` and `Sync` as on Linux. Three attribute setters and `pthread_mutex_getprioceiling` now have the pointer constness of [`pthread.h`](https://github.com/waffle-computer/wasi-libc/blob/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc/libc-top-half/musl/include/pthread.h). `src/new/waffle/pthread.rs` adds `pthread_atfork` for both profiles and `pthread_kill` for the threads profile, whose C library alone [defines it](https://github.com/waffle-computer/wasi-libc/blob/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc/libc-top-half/musl/src/thread/wasi-threads/pthread_kill.c). The ABI probe defines C objects with `PTHREAD_MUTEX_INITIALIZER` and `PTHREAD_COND_INITIALIZER` and compares their bytes with the Rust constants. The [lock test](../tools/rust-sdk/locks.test.ts) runs these calls and the unchanged parking_lot_core 0.9.12 crate on Linux and in both profiles, and compares the output. Waffle's C library has no robust or priority-inheriting mutexes. It answers `EINVAL` and `ENOTSUP` when a program asks for them.

Both Rust sources use the MIT or Apache-2.0 license. The target generator, staging code, ABI comparisons and test commands are original. The Unix command uses the published same-file and walkdir 2 crates unchanged.

The bindings in `src/new/waffle` expose `posix_spawn_file_actions_addclosefrom_np` and `POSIX_SPAWN_SETSID` from
[`spawn.h`](https://github.com/waffle-computer/wasi-libc/blob/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc/libc-top-half/musl/include/spawn.h).
`posix_spawn` starts the child in a session or a process group of its own when a program sets
`POSIX_SPAWN_SETSID` or `POSIX_SPAWN_SETPGROUP`.

The Rust declarations in `src/new/waffle/events.rs` follow
[`sys/inotify.h`](https://github.com/waffle-computer/wasi-libc/blob/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc/libc-top-half/musl/include/sys/inotify.h).
The C wrapper translates `IN_CLOEXEC` and `IN_NONBLOCK` from file flags to
kernel flags. The ABI probe checks the event header and reads both halves
of a rename separately to verify their shared cookie.

The network bindings in `src/new/waffle/net.rs` follow the headers of
[Waffle libc 0.4.38](https://github.com/waffle-computer/wasi-libc/tree/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc/libc-top-half/musl/include).
The lookup flags, `EAI_*` errors, `NI_*` flags and `getnameinfo` come from [`netdb.h`](https://github.com/waffle-computer/wasi-libc/blob/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc/libc-top-half/musl/include/netdb.h), and `res_init` from `resolv.h`.
`IF_NAMESIZE` and the `IFF_*` flags come from `net/if.h`, `ip_mreqn`, `ip_mreq_source`, `in6_pktinfo` and the `IP_*` and `IPV6_*` options from
`netinet/in.h`, the `TCP_*` options from `netinet/tcp.h`, and `mmsghdr` from `sys/socket.h`. `IPPROTO_ICMP` and
`IPPROTO_RAW` come from
[`__header_netinet_in.h`](https://github.com/waffle-computer/wasi-libc/blob/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc/libc-bottom-half/headers/public/__header_netinet_in.h).
The names and integer types match those that
[Rust libc](https://github.com/rust-lang/libc/tree/ccc2ff4aaab962f7fde7b8edda7379c045b1ca12/src/unix/linux_like)
uses on Linux, except `NI_MAXSERV` and `NI_NUMERICSCOPE`. It has those only for other systems, and the types here match NetBSD and Apple. The values are Waffle's.

`struct ifaddrs`, `getifaddrs` and `freeifaddrs` come from `ifaddrs.h`. C declares `ifa_ifu` as a union of two pointers of one
type, and the binding has one pointer, as Rust libc does on Linux.
[`getifaddrs`](https://github.com/waffle-computer/wasi-libc/blob/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc/libc-bottom-half/sources/waffle-ifaddrs.c)
lists only the guest's `lo` addresses. Without the socket object it fails with `ENOSYS`.

`waffle-sockets.o` holds the resolver. `libc.a` has weak refusals for `getaddrinfo` and `getnameinfo` and nothing for
`res_init`, so a link without the socket object fails on that name. The ABI probe checks both.

`src/new/waffle/process.rs` exposes the signal number, value and notification method of
`struct sigevent` and the `SIGEV_*` constants from Waffle libc 0.4.34's
[`signal.h`](https://github.com/waffle-computer/wasi-libc/blob/4a1268711447eee4ab1a4bf2f9ce8bb04fa2f342/libc-top-half/musl/include/signal.h).
The thread notification union stays opaque. In `src/new/common/wasi_libc.rs`,
`FD_ZERO` initializes the entire `fd_set`. Callers such as nix can pass uninitialized
storage and then copy the whole set. With `extra_traits`, two sets are equal when they hold the
same descriptors. `FD_CLR` and `select` reorder the array and leave old descriptors behind its end.

`sigset_t` has C's 128 bytes, but
[`sigemptyset`](https://github.com/waffle-computer/wasi-libc/blob/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc/libc-top-half/musl/src/signal/sigemptyset.c)
and `sigfillset` write only the first eight, one bit for each of the 64 signals. The binding declares the rest as Rust libc's
`Padding`, so comparing and hashing never read it.

With `extra_traits`, `sigaction` compares and hashes its handler, mask and flags.
[Rust libc's musl definition](https://github.com/rust-lang/libc/blob/ccc2ff4aaab962f7fde7b8edda7379c045b1ca12/src/unix/linux_like/linux/musl/mod.rs#L89-L96)
derives these traits and includes `sa_restorer`. Waffle leaves that field out because libc never uses it and callers can leave it
unwritten. `tm` leaves out `__tm_nsec` for the same reason: `timegm` and `mktime` copy stack bytes into it, and `gmtime_r` and
`localtime_r` skip it. `sockaddr_storage` has none of these traits. Its data stays `MaybeUninit`, since the kernel writes only the bytes of the
actual address.

Programs can use `struct tm` and the calendar calls `gmtime_r`, `localtime_r`, `mktime`,
`timegm` and `tzset`. The bindings also declare `putenv`, `strsignal`, `sync`,
`getpriority` and `setpriority`, the calls that set one user or group ID, and `getitimer`
and `setitimer` with `struct itimerval`. They follow the headers in
[Waffle libc 0.4.38](https://github.com/waffle-computer/wasi-libc/tree/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc/libc-top-half/musl/include).
WASI and Waffle share the declarations of `putenv` and the four conversions. Their `tm`
differs. Waffle uses the names `tm_gmtoff` and `tm_zone`, as on Linux. The offset is a C `int`
and not a `long`, and the extra `__tm_nsec` field keeps its C name.

The [test command](../tools/rust-sdk/process/src/bin/calls.rs) prints the same lines on Linux
and Waffle. It also checks where Waffle refuses a call:

- `setuid`, `seteuid`, `setgid` and `setegid` accept only the current ID. Any other fails with `EPERM`.
- `setpriority` accepts only zero. A negative value fails with `EACCES`, a positive one with `EPERM`. `PRIO_PGRP` and `PRIO_USER` fail with `ENOTSUP`.
- `ITIMER_VIRTUAL` and `ITIMER_PROF` fail with `ENOTSUP`.

`lockf` and its `F_LOCK` family of commands set `fcntl` record locks relative to the file position. The C library
has had the function since `waffle-v0.4.36`.

## Entropy for Unix Wasm

The SDK patches the published `getrandom` sources from crates.io. Each
release uses its existing `getentropy` backend and reads failures through
`libc::__errno_location` on Waffle.

- [0.2.17](https://github.com/rust-random/getrandom/tree/b625985d852600a3eeb68556811e59e7c9a6a098) selects the backend in `src/lib.rs`. In `src/util_libc.rs`, the patch selects the errno accessor and excludes the unused weak symbol lookup. Static commands lack `dlsym` and `RTLD_DEFAULT`.
- [0.3.4](https://github.com/rust-random/getrandom/tree/38e4ad38309a85b56eef4fc759535ccfc322ba9a) selects libc in `Cargo.toml`, the backend in `src/backends.rs` and the errno accessor in `src/util_libc.rs`.
- [0.4.3](https://github.com/rust-random/getrandom/tree/5e7cd5733536844a9856dc7259bd4696bbe5e3ae) makes the same selections with the errno accessor in `src/utils/get_errno.rs`.

The upstream crates use the MIT or Apache-2.0 license. The SDK staging code
and [test wrapper](../tools/rust-sdk/getrandom/src/probe.rs) are original.
Only the test wraps `getentropy`. It counts calls and checks that an oversized
request reaches libc and returns its error.

## Unix file timestamps

[filetime 0.2.29](https://github.com/alexcrichton/filetime/tree/ab5ee65b5e4fe2de19dbe7d4fe08bc31e945949c)
uses the MIT or Apache-2.0 license. On a Wasm target in the Unix family,
the SDK patch selects the Unix implementation in `src/lib.rs` and the
existing `utimensat` path in `src/unix/mod.rs`. This lets a program set
the timestamps of a symbolic link without changing the target file.
The [SDK fixture](../tools/rust-sdk/dependencies/src/main.rs) checks both.

## Errno for Unix Wasm

`tools/rust-sdk/errno.patch` changes two releases of
[errno](https://github.com/lambda-fairy/rust-errno), under the MIT or
Apache-2.0 license. `rustix` uses 0.3.14 and `pager` uses 0.2.8. On a system
it doesn't know, errno links against a C function named `errno_location`,
which no C library has. The patch selects `__errno_location` on Waffle.

- [0.2.8](https://github.com/lambda-fairy/rust-errno/tree/f800220316aa06a32bfb8a0bea9b04c326353b88) changes in `src/unix.rs`.
- [0.3.14](https://github.com/lambda-fairy/rust-errno/tree/ffc03bfb9eb491013567115e6eea560948cd9e52) changes in `src/unix.rs`. Its manifest also lists `waffle` among the known systems, so a host build prints no warning about the name.

The [pager test](../tools/rust-sdk/pager/src/main.rs) is original. It runs the published
[pager 0.16.1](https://crates.io/crates/pager/0.16.1) unchanged, which forks and passes a
variable with `putenv`.

## Rustix on libc

`tools/rust-sdk/rustix.patch` changes
[rustix 1.1.4](https://github.com/bytecodealliance/rustix/tree/c4caf5caaa7e93828a2e4a4cdba1dd0171e45717),
under Apache-2.0 with the LLVM exception, Apache-2.0 or MIT. Waffle already
gets rustix's libc backend because it isn't Linux. The patch tells that
backend what Waffle's C library has.

- `src/backend/libc/io/errno.rs` leaves out the errors that `errno.h` doesn't define, the same ones rustix leaves out on WASI.
- `src/backend/libc/fs/types.rs` leaves out `O_ASYNC` and the `FALLOC_FL_*` flags. It adds `O_PATH`, `O_RSYNC` and the mount flags that `statvfs` reports.
- `src/ioctl/mod.rs` uses the `int` request type of the C prototype.
- `src/lib.rs` leaves out weak symbol lookup. Static commands have no `dlsym`.
- `src/pty.rs` and `src/backend/libc/pty/syscalls.rs` name a pseudoterminal with `ptsname_r`.
- `src/termios/ioctl.rs` leaves out exclusive terminal access, and `src/backend/libc/pipe/types.rs` leaves out `O_DIRECT`.
- `src/termios/types.rs` gives `Termios` the line discipline byte that `struct termios` has. It reads the speeds with `cfgetispeed` and `cfgetospeed`. An input speed of zero means the output speed.
- `src/backend/libc/termios/syscalls.rs` returns `ERANGE` from `tcgetattr` for a speed code without a meaning, which the getters could not return. It also returns `EOPNOTSUPP` from `tcgetpgrp` for a terminal without a foreground group, as on Linux.
- `Cargo.toml` lists `waffle` among the known systems.

The [test command](../tools/rust-sdk/tempfile/src/main.rs) is original. It
uses the published `tempfile` 3.27.0 unchanged.

## Mio on epoll

`tools/rust-sdk/mio.patch` changes
[mio 1.2.6](https://github.com/tokio-rs/mio/tree/b6b7167781c1e6627d68896793782ed19d4064fe),
under the MIT license. The published release refuses Wasm targets other than
WASI and Emscripten. The patch adds Waffle to the systems that have these calls.

- `src/lib.rs` accepts the target.
- `src/sys/unix/mod.rs` selects the `epoll` selector and the `eventfd` waker. Mio's `poll` selector stops watching a `SourceFd` for reads after its first event, so a terminal program would see one key.
- `src/sys/unix/net.rs`, `tcp.rs` and `pipe.rs` create nonblocking descriptors with `SOCK_NONBLOCK`, `accept4` and `pipe2`. `net.rs` also leaves out `sin_zero`, which Waffle's `sockaddr_in` doesn't have.
- `Cargo.toml` lists `waffle` among the known systems.

The [test command](../tools/rust-sdk/mio/src/main.rs) is original.

## Socket2 on Waffle

`tools/rust-sdk/socket2.patch` changes
[socket2 0.6.7](https://github.com/rust-lang/socket2/tree/4104b6ab46442f9de31bb8452b2d78143b0cb3ee),
under Apache-2.0 or MIT. The published release already takes its Unix
implementation for Waffle. The patch tells it which calls and names Waffle's C
library has.

- `src/sys/unix.rs` and `src/socket.rs` create nonblocking, close-on-exec descriptors with `SOCK_NONBLOCK`, `SOCK_CLOEXEC` and `accept4`. They also offer the keepalive interval and retries, and read whether a socket listens, its domain and its protocol, as on Linux.
- `src/sys/unix.rs` also offers the IPv6 traffic class.
- These files and `src/lib.rs` leave out raw and sequenced-packet sockets, ICMPv6 and out-of-band data, as on WASI. The C headers have no numbers for them.
- `src/sys/unix.rs` defines `SO_REUSEPORT` as 15, its number on Linux, because the C headers don't name it. The kernel answers it with `ENOPROTOOPT`.
- `src/sockaddr.rs` leaves out `sin_zero`, which Waffle's `sockaddr_in` doesn't have.
- `Cargo.toml` lists `waffle` among the known systems.

## Tokio on Waffle

`tools/rust-sdk/tokio.patch` changes
[tokio 1.55.1](https://github.com/tokio-rs/tokio/tree/72d242f2e21b021a3a2abeac0d60b11acc009e1d/tokio),
under the MIT license. The published release refuses its features for files,
processes, signals, sockets and worker threads on Wasm targets other than
Emscripten.

- `Cargo.toml` depends on `socket2` for Waffle and lists it among the known systems.
- `src/lib.rs` accepts all features on Waffle. It refuses `rt-multi-thread` on the target without threads, where a runtime could not start its workers.
- `src/net/unix/ucred.rs` reads a peer's credentials with `SO_PEERCRED`, as on Linux.
- `src/net/udp.rs` and `src/net/tcp/socket.rs` offer the IPv6 traffic class.
- `src/signal/unix.rs` has room for the real-time signals, as on Linux, so a program can listen for one.

The [test command](../tools/rust-sdk/tokio/src/main.rs) is original. It uses
both crates.

## Chrono on Unix

`tools/rust-sdk/chrono.patch` changes
[chrono 0.4.46](https://github.com/chronotope/chrono/tree/99a1d562396591b6b6785c976a902596aa1a0d27),
under MIT or Apache-2.0. `Cargo.toml`, `src/datetime/mod.rs`, `src/offset/local/mod.rs`
and `src/offset/utc.rs` exclude Unix from the Wasm JavaScript bindings.
This leaves `SystemTime` and the existing Unix time zone reader in charge.
Chrono enables the `fallback` feature of `iana-time-zone`. Its generic
`src/platform.rs` returns `GetTimezoneError::OsError` on Waffle, so Chrono
uses UTC if it can't read a zone from `TZ` or `/etc/localtime`.

## Nix on Waffle

`tools/rust-sdk/nix.patch` changes
[nix 0.32.0](https://github.com/nix-rust/nix/tree/a823fa9a8af4813a35f4f3eaa98b9a5abeab9835),
under MIT. `build.rs` names the Waffle target alongside the other OS aliases.

- `src/errno.rs` reads `__errno_location` and shares the closest list of errors, Haiku's. Each system takes its own values from libc. Waffle includes `EAFNOSUPPORT`, `ENOTRECOVERABLE`, `EOWNERDEAD` and `ENOTCAPABLE` and leaves out `ESHUTDOWN`, `EHOSTDOWN` and `ENOATTR`.
- `src/dir.rs`, `src/env.rs` and `src/features.rs` select `d_ino`, `clearenv` and atomic close-on-exec for sockets.
- `src/fcntl.rs`, `src/poll.rs` and `src/unistd.rs` select Waffle's open and poll flags, file advice and allocation calls, `ppoll`, `pipe2`, `dup3`, `fdatasync`, `sync`, `daemon` and the Unix password record without BSD fields. They omit `chroot`, `sethostname` and `acct`.
- `src/sys/signal.rs` selects the 31 signals in Waffle's headers and `sigsuspend`. `src/sys/pthread.rs` has `pthread_kill` only with atomics.
- `src/sys/termios.rs` uses the line discipline byte, baud rates and all input, output and local flags in Waffle's `termios.h`. nix drops a flag it doesn't name when a program reads and writes the settings back.
- `src/sys/wait.rs` offers `waitid` and its flags. `src/sys/mod.rs` and `src/sys/ioctl` select `epoll`, `eventfd`, `signalfd`, `inotify` and Linux's `ioctl` macros.
- `src/time.rs`, `src/sys/mman.rs`, `src/sys/resource.rs` and `src/lib.rs` leave out what Waffle's C library doesn't have or always refuses: `clock_settime`, `mlockall`, `munlockall`, `MAP_NORESERVE`, `MADV_FREE`, `getrusage` and `syslog`. A clock ID is an address in Waffle's C library, so `ClockId` has no order and no number to print.

## num_cpus on Waffle

`tools/rust-sdk/num_cpus.patch` changes
[num_cpus 1.17.0](https://github.com/seanmonstar/num_cpus/tree/342af76b486335e5a955c7314fc96cd104e7a17b),
under MIT or Apache-2.0. On the threads target `src/lib.rs` asks `sysconf`, as
on macOS. Without the patch it answers 1, as for every system it doesn't know.
The private target keeps that answer, because it can't start threads.
`Cargo.toml` lists Waffle as a known system.

## Walkdir on Waffle

`tools/rust-sdk/walkdir.patch` changes
[walkdir 3.1.1](https://github.com/BurntSushi/walkdir/tree/b060d3a17dc1cae51281120a711aa24c55487899),
under the Unlicense or MIT. `src/os/unix/dirent.rs` reads a NUL-terminated
`d_name`, `d_type` and `d_ino`. `src/os/unix/errno.rs` selects
`__errno_location` so the directory reader can distinguish an error from
the end of a directory. `Cargo.toml` lists Waffle as a known system.

The [test command](../tools/rust-sdk/unix-crates/src/main.rs) for Chrono,
nix, num_cpus and walkdir is original.

## Empty backtraces

`tools/rust-sdk/backtrace.patch` changes
[backtrace 0.3.76](https://github.com/rust-lang/backtrace-rs/tree/775f6a1ba62e7d35a1fac76e64c61d9d4687b5f2),
under the MIT or Apache-2.0 license. The crate calls libunwind on every Unix
system, and a command that uses it fails to link because Waffle has no such
library. WebAssembly code cannot read its own call stack. The crate already
has empty versions of its stack walker and symbol lookup for systems like
this, and the patch selects them on Waffle.

- `src/backtrace/mod.rs` selects `noop.rs`, so a backtrace has no frames.
- `src/symbolize/mod.rs` selects `noop.rs`, so `resolve` finds no symbols. This keeps the DWARF reader out of commands that call it.

`std.patch` makes the same two changes to the copy of this crate in Rust's
standard library. The [SDK fixture](../tools/rust-sdk/dependencies/src/traces.rs)
checks real frames on Linux and an empty backtrace on Waffle.

## Packaged target validator

The runtime package's `tooling/program/rust-sdk.tar.gz` contains
[Ajv 8.20.0](https://github.com/ajv-validator/ajv/tree/v8.20.0), which checks
the SDK's target specifications against rustc's schema. `Bun.build` puts its
draft 2020-12 entry and the parts it loads of
[fast-deep-equal](https://github.com/epoberezkin/fast-deep-equal),
[fast-uri](https://github.com/fastify/fast-uri) and
[json-schema-traverse](https://github.com/epoberezkin/json-schema-traverse)
into one minified file without source changes. `bun.lock` pins their versions.
fast-uri uses the BSD-3-Clause license and the others use MIT. Their license
texts are beside the file. The [packaging code](../tools/rust-sdk/package.ts)
is original.

## Go standard library

[Go 1.27.5](https://github.com/golang/go/tree/go1.27.5) uses the [BSD-3-Clause license](../tools/go-sdk/LICENSE).
The [Go SDK](../tools/go-sdk/README.md) compiles programs with the official toolchain and
replaces `internal/syscall/unix/at_wasip1.go`, `os/stat_wasip1.go`, `runtime/fds_nonunix.go`,
`syscall/fs_wasip1.go`, `syscall/syscall_wasip1.go` and `time/zoneinfo_wasip1.go` through Go's
`-overlay` flag. The changes call `runtime_fs` for modes, creation modes, `umask` and the current
folder, and leave `..` in paths to the kernel. Two files do what Go's own code does on Unix:
`runtime/fds_nonunix.go` opens `/dev/null` for closed standard descriptors as `runtime/fds_unix.go`
does, and `time/zoneinfo_wasip1.go` is `time/zoneinfo_unix.go` with another build tag. A Go program that the SDK builds contains them. `tests/go-tests.patch`
only takes out lines of Go's tests that skip rights and paths on WASI, and nothing that ships contains it.

## Device number macros

Neither installed profile includes `sys/sysmacros.h`. The ABI probe uses an unchanged copy of [musl's header in Waffle libc 0.4.17](https://github.com/waffle-computer/wasi-libc/blob/5dfbf82247a5ab6d2428806e1390fb716061601a/libc-top-half/musl/include/sys/sysmacros.h) under the [musl MIT license](https://github.com/waffle-computer/wasi-libc/blob/5dfbf82247a5ab6d2428806e1390fb716061601a/libc-top-half/musl/COPYRIGHT). The probe compares Rust's `major`, `minor` and `makedev` with the C macros across both bit boundaries and the full width of `dev_t`.

## WIT surface experiment

The experiment patched Microsoft's browser runtime abstraction in a
temporary build. The stock module loaded the connection implementation
before installing its runtime abstraction. Moving two imports into the
connection factories let initialization finish. The experiment used the
generator and its synchronous import adapter. The Waffle adapter and WIT
interface were original. The generated files kept the Microsoft header.
The patch is not in this checkout.
[Pinned source and notice](https://github.com/microsoft/vscode-wasm/tree/7585d3902cad4948f2f8852006d3714b2a9afb1f/wasm-component-model)

## Patched wasi-libc preopen scan

`waffle-computer/wasi-libc` (`waffle` branch, `preopen-scan`, pinned by `packages/waffle/scripts/wasi-libc.json`) adapts wasi-libc `libc-bottom-half/sources/preopens.c` at revision `1b72a152edb3`, the source revision recorded by wasi-sdk 35. The adapted branch handles an open non-preopen descriptor in the fd-3 scan: `fd_fdstat_get` success continues to the next descriptor, `BADF` ends discovery at the first empty slot, and every other error follows the existing error path. `scripts/build-wasi-libc.sh` installs the pinned prebuilt `wasm32-wasip1` sysroot built from that fork with wasi-sdk 35. Consumers must use the resulting sysroot and pin the matching Waffle commit; Waffle does not provide a compatibility path for an unpatched libc scan.

The fork also adapts `libc-bottom-half/sources/__wasilibc_fd_renumber.c` and `preopens.c`.
The same lock protects descriptor changes and preopen eviction. A successful renumber moves
the source prefix and evicts the old target. A failed duplication leaves both entries intact.
`chdir.c` owns its prefix while it checks the directory. Only a plain link has this table. A program
with `waffle-process.o` leaves its paths to the kernel and keeps no list.

## LLVM exception support

The C++ companion builds LLVM 23.1.6 at `5b10d2d74929eae78912771222c9855af97496f4`.
The fork applies wasi-sdk 35’s `llvm-sysroot-pr-209282-and-pr-222747.patch` from
`patches/llvm/` so libc++abi supplies the Wasm personality routine
`__gxx_wasm_personality_v0` expected by the compiler.

## Extraction provenance

The repository was extracted with its rewritten commit history, including predecessor paths for the WASI shim, filesystem scaffold and memory views.

## Waffle landing page

| Source                                                                                                                                                        | Class            | Revision and local change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `site/src/components/*.astro`, `site/src/layouts/Page.astro`, `site/src/pages/*`, `site/src/styles/*.css`, `site/src/data/*.ts`, `site/src/scripts/home/*.ts` | Original adapter | Astro renders the shell trace, process table, subsystem drawings and code panels at build time. The catalog reads package manifests. The diagrams share one motion control. Sharp renders the 1200 × 630 social card from the same process board during the build. No upstream code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `site/scripts/*.ts`, optional bundle-analysis hook in `site/astro.config.ts`                                                                                  | Original adapter | The landing smoke check and bundle inspection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `site/src/assets/*.woff2`                                                                                                                                     | Adaptation       | `martian-mono.woff2` is Google Fonts' Martian Mono v6 latin file, subset to Basic Latin, Latin-1 and common punctuation, then instanced with fontTools 4.68.0 at `wdth` 100 with `wght` 400 to 700 (15,312 bytes). `bricolage-grotesque-text.woff2` (33,524 bytes) and `bricolage-grotesque-display.woff2` (66,052 bytes) come from `ofl/bricolagegrotesque/BricolageGrotesque[opsz,wdth,wght].ttf`, version 1.001, in google/fonts at commit `6ce172f74aa355ea43eb964fa4a91570a4d3064d` (SHA-256 `413e7357809ddd12fd80a96a8a396de0e401638d4acd3cb3e37532f0472ac682`). fontTools 4.68.0 `varLib.instancer` limits the text face to `wght` 400:650, `wdth` 100, `opsz` 14 and the display face to `wght` 680:750, `wdth` 90:92, `opsz` 24:96; `pyftsubset` then keeps the same Unicode ranges as `martian-mono.woff2` plus the `tnum` and `pnum` features. Both faces share one family name and split by weight, so body text (up to 650) and headings (from 680) each load only the axes they use. `fredoka-wordmark.woff2` (3,724 bytes, inlined into the page) is Google Fonts' Fredoka v17 latin file, version 2.001 (SHA-256 `ee61b48acab42fcfee4e1c398b03bbae7e09d1be8471779c440a97dc85118c16`), subset with `pyftsubset` to a to z for the wordmark; it keeps the font's kerning. The page at `/` loads 118,612 font bytes in all. The SIL Open Font License allows modified versions, and none of the three families declares a Reserved Font Name. Notices are in `site/public/assets/FONTS-LICENSE.txt`. |
| `site/public/favicon.svg`                                                                                                                                     | Original adapter | A waffle icon drawn for the site in the landing palette.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

The site has no bitmap images or video: the page at `/` draws inline SVG with CSS. Links point to Waffle's GitHub repository and documentation, the Bash Web repository and the `https://bun.waffleos.dev/` Bun sandbox. The program packages listed on the page link to their directories under `packages/`.

## Runtime name lookup

`kernel/page/own/network/name-lookup.ts` gives `RuntimeNetwork.lookup` the result a guest's `getaddrinfo`
gets: the same addresses, scope IDs, order and error for the same name, flags, egress record and
`/etc/hosts` bytes. It ports musl 1.2.6 as the pinned wasi-libc builds it
(upstream `1b72a152edb329d7b8400d03d5db85ede3dd13ac`, fork tag `waffle-v0.4.38`):

- `src/network/lookup_name.c`: the backend order (literal, `/etc/hosts`, DNS); `name_from_hosts`
  with its `fgets` into a 512-byte line, the `#` cut, the `strstr` match that needs whitespace on
  both sides of the name (lines 64-69) and the 48-address cap; `name_from_dns` with A asked before
  AAAA, its RCODE checks, the replies read last first and `dns_parse_callback`'s cap and length
  checks; `AI_V4MAPPED`/`AI_ALL`; and the destination sort (`defpolicy`, `scopeof`, `prefixmatch`,
  the `DAS_*` key). `browser/net/lookup/address-order.ts` holds the sort.
- `src/network/lookup_ipliteral.c` with the fork's change: a scope must be decimal digits up to
  `UINT_MAX`, since WASI has no interface names.
- `src/network/res_msend.c`, lines 179-271: `browser/net/lookup/dns-send.ts` sends the queries and retries
  them as `__res_msend_rc` does with `timeout:5` and `attempts:2`, its defaults. Every query
  goes out at the start and again after `retry_interval` (2.5 s) while it has no accepted reply. A
  `SERVFAIL` reply is sent again at once while the round's `servfail_retry` budget (twice the
  number of queries, reset each round) lasts, and is dropped after that. A reply with any RCODE
  but NOERROR or NXDOMAIN is dropped. The deadline is `t0 + timeout` from the start, by the
  monotonic clock, and is checked before every send and on every reply, so a page that resumes
  after a stall sends no overdue retry and takes no late reply; a query still without a reply then
  is `EAI_AGAIN`.
- `src/network/dns_parse.c`: `parsedAnswers` in `browser/net/dns-message.ts`, including its name
  skip and its use of TYPE's low byte.
- `src/network/res_mkquery.c`: `nameQuery` in `browser/net/dns-message.ts`, for standard queries of
  the class Internet. Three things differ. The AD flag stays off, because nothing here reads that
  flag of a reply. The ID is 0 until `kernel/sockets/questions.ts` puts one in as it sends the query.
  And the caller has already cut the dot at the end and refused the empty name, for which musl's
  function writes a query.
- `src/network/inet_aton.c`, `inet_pton.c` and `inet_ntop.c`: `browser/net/lookup/inet-text.ts`, with
  `strtoul` saturating at wasm32's `ULONG_MAX`.

No source is copied. Local changes and reasons:

- A query goes straight to the page's `resolve` (`kernel/sockets/questions.ts`, which the kernel's
  name server uses too), not over a UDP socket. The caller gets the whole answer, as a guest's TCP
  retry gets it, so `__res_msend_rc`'s TCP path has no counterpart, and the port parses the first
  4800 bytes as musl does.
- The returned promise belongs to one settle gate (`browser/net/lookup/lookup-gate.ts`): aborting the
  caller's signal, or the start of runtime disposal, rejects it at once with the abort reason or
  the disposal error and cancels the retry timers and exchanges underneath, whose later results are
  ignored. A guest has no counterpart.
- The sort works out what a new UDP socket's `connect` and `getsockname` would give
  (`kernel/page/own/network/name-service.ts`) instead of opening one.
- `/etc/resolv.conf` is not read. Changing it changes what guests do, but not runtime lookups.
- An `/etc/hosts` over 1 MiB fails the lookup with `EAI_SYSTEM`; musl scans any size.

## Memory group sources

The memory group owner, member imports, pin management and heap accounting
in `group/state.ts` were original Waffle code. The current kernel does not
install these services. See [memory groups](memory-groups.md).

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

The Rust SDK supplies the expected private memory maximum to the same verifier.
The stack check in `tools/program-fork-wasm.ts` reuses Waffle's Wasm reader to
find the named stack pointer and verify its initializer before stripping.
Both checks are original Waffle code.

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
`1bf9291451587b9b36786513dba817e855d470cb`. The setup action comes from `.github/actions/setup-tools/action.yml` at the same revision.
The release cache action starts from bun-wasm `.github/actions/release-downloads/action.yml`
at `b753bcd1fa4aff3089c304286c248a3da8a6e1e6`.

Waffle changes script paths to `tools/`, keeps the bootstrap installer private,
requires a token for uncached CI release requests, and saves cache snapshots only
after the completed asset inventory grows. The bootstrap restores setup-bun's
`bunx` symlink and safely recreates it when a job provisions Bun again.
The bootstrap asks again after a busy answer or a broken connection. `saveReleaseResponse` therefore
waits until the file is closed: a file that opens late would empty what the next try has written.
The inventory hashes original-URL keys, not temporary signed URLs or credentials.
Warm jobs restore the same snapshot without saving a duplicate. Local non-CI use retains unauthenticated fetching. Binaryen 133, sccache 0.19.0,
wasi-sdk 35, jq 1.8.2, Wasmtime 49.0.3, Bun 1.4.4, the original Node selectors,
relay image archives, and `@shaulavo/standards`'s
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

`testing/page-runner/inspector-plist.ts` adapts an earlier bounded binary-plist codec of the same author from the November 6, 2026 `bun-inspector-owned-page-dev/wir/plist.ts` diagnostic. Its four-byte framing and binary-plist parsing are retained. Equivalent allocation-free ASCII and surrogate checks replace the original regular expression and ES2024 string helper for the repository lint and ES2023 type target. It is not an Apple or Appium implementation copy.

`inspector-endpoint-receipt.ts` adapts the same original diagnostic family's `bun-inspector-native-helper/adapter/receipt.ts`. It retains exact receipt validation and removes control-mode parsing and the hard-coded device. The sole SafariDriver supplies the selected Simulator ID.

`inspector-stream.ts`, `safari-observer.ts`, `inspector-endpoint.ts`, and `browser-observation.ts` are original adapters. WIR selectors, sender/destination keys and target wrappers follow Appium `appium-remote-debugger` revision `cb98aa8766f71a9baed712ee21e6779d8a812b4e`, `lib/rpc/remote-messages.ts` and `lib/rpc/rpc-message-handler.ts`. Domain events follow WebKit revision `4c54bb31e84b34d1ea49748e55bcdbad1499629a`, `Source/JavaScriptCore/inspector/protocol/Worker.json`, `Network.json`, and `InspectorWorkerAgent.cpp`. These are protocol references, not copied implementations or a claim about installed Safari.

The local transport owns actual writes and both inner and outer Target replies through `HostConsumers`. Missing or refused replies fail command settlement, including startup continuation and shutdown. Boundary-aligned EOF is accepted only during owned socket close; unexpected or truncated EOF remains loss. It reduces events before completing a later received reply. It does not use the old diagnostic controller, pause-on-start, Automation, Inspector application execution, cache mutation, or a second WebDriver session. Worker enable's startup wait is released only by the promptly owned `Worker.initialized` handshake. Native endpoint discovery requires an explicit receipt and existing read-only helper path. The adapter invokes that helper for fresh exact-device metadata, compares the live boot/process/socket binding with the receipt and checks the current socket node. It does not scan private profiles or bundle a helper binary. Exact installed event coverage and ordering against WebDriver completion remain unproved until real execution.

The peer-close boundary in `host-drive.ts` and `browser-observation.ts` is an original adapter.
It follows playwright-core 1.66.1, resolved by `bun.lock`: server `Page` close awaits page
closure in `packages/playwright-core/src/server/page.ts`; WebKit `WKPage.closePage` and
`WKBrowser._onPageProxyDestroyed` calling `WKPage.didClose` in `server/webkit/wkPage.ts`
and `wkBrowser.ts` involve no all-Worker termination join. Since 1.65, page disconnect also
calls `clearWorkers`, which closes each server `Worker` synchronously and emits its `close`
event; that is bookkeeping, not a wait for the Worker's thread to end. The cached
`lib/coreBundle.js` SHA-256 is
`25ccfd330316c795011c727fbdf4b1ebef6d63eb1f2fa02759c7e45eff94f873`.
These are behavior references. No implementation is copied, and they establish no Safari
Worker termination or physical thread-death proof.

### Ordinary page console observation

`testing/page-runner/console-observation.ts`, `safari-console.ts`, and
`playwright-observer.ts` are original adapters. The Console domain and direct-worker
forwarding use WebKit revision `3d3257150c40a1aabdc5f8b48d5b33d0413674cb`,
`Source/JavaScriptCore/inspector/protocol/Console.json`,
`Source/JavaScriptCore/inspector/agents/InspectorConsoleAgent.cpp`, and
`Source/WebCore/inspector/agents/InspectorWorkerAgent.cpp` as protocol references.
Classification follows the original oracle's Playwright 1.66.1 behavior in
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

## WASI Preview 1 command cwd routing

The Waffle fork adapts `libc-bottom-half/sources/{posix,at_fdcwd,chdir,getcwd,preopens}.c`
from [wasi-libc at 1b72a15](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac).
Its original `waffle-process.c` selects the hooks in `waffle-fs-hooks.c`. Libc takes one base
for both operands of a rename or link. It copies the matching prefix while the table is locked
so a preopen reset cannot free it during `chdir`. Discovery checks `fd_fdstat_get` after either
`BADF` or `INVAL` from `fd_prestat_get`. The command and reactor entry points need no cwd setter.

The host profile, stock Node command runner and linked artifact checks are original Waffle code.
The process object precedes libc at final link so an unmodified program can use pipes and descriptor
duplication without opting into fork.

## WASI Preview 1 process surface

`waffle-computer/wasi-libc` (`waffle` branch, `process-descriptors`, pinned by `packages/waffle/scripts/wasi-libc.json`) adapts these upstream files from [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (for wasi-sdk 35.0; wasi-libc is Apache-2.0 with LLVM Exception / MIT, cloudlibc is BSD-2-Clause, musl is MIT):

- `libc-bottom-half/headers/public/__header_fcntl.h`: `O_CLOEXEC` becomes `0x20000000`, a bit that `openat` passes to neither `path_open` fdflags nor oflags.
- `libc-bottom-half/cloudlibc/src/libc/dirent/opendirat.c`: starting in `waffle-v0.4.19`, directory streams request `O_CLOEXEC` at open time. With the process profile, a concurrent spawn cannot inherit the descriptor.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: through `waffle-v0.4.16`, `open(O_CLOEXEC)` calls `__waffle_fd_cloexec` after the open. This leaves two separate operations on a shared descriptor table. The [open profile](host-abi.md#libc-profile-imports) accepts close-on-exec at descriptor installation.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/fcntl.c`: on Preview 1, `F_GETFD` and `F_SETFD` call `__waffle_fd_cloexec`, and `F_DUPFD` and `F_DUPFD_CLOEXEC` call `__waffle_fd_dupfd` after rejecting a negative minimum. Preview 2 and 3 keep upstream's code.
- `libc-bottom-half/CMakeLists.txt`: compiles the weak defaults into Preview 1 `libc.a` and builds the opt-in object `lib/wasm32-wasip1/waffle-process.o` with `_WASI_EMULATED_SIGNAL`.
- `libc-top-half/CMakeLists.txt`: installs musl's `<sys/wait.h>`, which upstream wasi-libc leaves out, so its `WIFEXITED`, `WEXITSTATUS`, `WIFSIGNALED` and `WTERMSIG` macros are reused unchanged.
- `libc-top-half/musl/include/sys/wait.h`: exposes `wait`, `waitpid`, and `waitid` (`idtype_t`, `P_ALL`, `P_PID`, `P_PGID`, `WEXITED`, `WSTOPPED`, `WCONTINUED`, `WNOWAIT`), exposes `wait3` and `wait4` under GNU or BSD feature macros, and keeps musl's `#include <signal.h>` under the outer POSIX/XOPEN/GNU/BSD guard without requiring `_WASI_EMULATED_SIGNAL`.
- `libc-top-half/musl/include/unistd.h`: declares `getpid` without upstream's deprecation and declares `getppid`. [Fork PR 28](https://github.com/waffle-computer/wasi-libc/pull/28) adds the Preview 1 declaration of `__waffle_fill_stdio` in `waffle-v0.4.15`.
- `libc-top-half/musl/include/signal.h`: declares `kill`.

Original Waffle code for the process profile:

- [Fork PR 30](https://github.com/waffle-computer/wasi-libc/pull/30) adds `libc-bottom-half/headers/private/wasi/waffle_open.h` in `waffle-v0.4.17`. It defines the open hook over `runtime_fs.path_open_mode`. The definition is strong in `libc-bottom-half/sources/waffle-fs-hooks.c` and weak in `libc-bottom-half/sources/waffle-process.c`, so either object supplies the same hook and linking both retains one definition. The private `__WAFFLE_OFLAGS_CLOEXEC` flag in `libc-bottom-half/headers/private/wasi/waffle_posix.h` lets `openat.c` request close-on-exec during installation, including on read-only opens.

- `libc-bottom-half/sources/waffle-process.c`: implements `__waffle_fill_stdio` over `runtime_proc.fill_stdio` so runtimes can fill missing standard streams without opening a path. It also defines `pipe`, `pipe2`, `dup`, `dup2`, `dup3`, `__dup3`, `getpid`, `getppid`, `kill`, `wait`, `waitpid`, `waitid`, `posix_spawn`/`posix_spawnp`, and the strong `__waffle_fd_cloexec` and `__waffle_fd_dupfd`, over `runtime_proc.pipe2`, `fd_dup`, `fd_cloexec`, `process_id`, `parent_process_id`, `kill`, `probe_process`, `signal`, `waitid`, and `spawn`. `wait`, `waitpid`, and `waitid` route exclusively through `runtime_proc.waitid` (zero `wait`/`wait_pid` imports). After a successful non-zero self-`kill`, it checks for a fatal signal (`RP_SIGNAL_CHECK_FATAL`) and invokes `waffle-signal.c`'s hidden `__waffle_signal_dispatch()` so deliverable handled signals run before `kill` returns. It encodes wait statuses in the Linux layout that musl's macros decode.
- `libc-bottom-half/sources/__waffle_process_default.c`: weak `__waffle_fd_cloexec` and `__waffle_fd_dupfd` with upstream's Preview 1 behaviour, so guests without the object import nothing from `runtime_proc`.
- `libc-bottom-half/headers/private/wasi/waffle_process.h`: the private prototypes the two share with `fcntl.c` and `openat.c`.

musl's syscall wrappers in `src/unistd` and `src/process` were not copied; Waffle's definitions call the kernel imports directly, and `kill` and `waitpid` combine several. The fixtures `packages/waffle/tests/fixtures/libc-process.c` and `libc-cloexec-stock.c` are original Waffle tests.

## WASI Preview 1 POSIX wiring

`waffle-computer/wasi-libc` (`waffle` branch, `posix-wiring`, pinned by `packages/waffle/scripts/wasi-libc.json`) adapts these upstream files from [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (for wasi-sdk 35.0; wasi-libc is Apache-2.0 with LLVM Exception / MIT, cloudlibc is BSD-2-Clause, musl is MIT):

- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: on Preview 1, an access mode of 0 becomes `O_RDONLY`. Linux code assumes `O_RDONLY` is 0 and passes no access bits for a read-only open; upstream rejects that with `EINVAL`.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/fcntl.c`: on Preview 1, `F_GETLK`, `F_SETLK` and `F_SETLKW` call `__waffle_fd_lock` instead of failing with `ENOTSUP`.
- `libc-bottom-half/CMakeLists.txt`: compiles the original `libc.a` units below into Preview 1 `libc.a` and builds `waffle-locks.o` as an installed startup object beside `waffle-process.o`.
- `libc-top-half/CMakeLists.txt`: installs musl's `<grp.h>`, `<paths.h>`, `<syslog.h>` and `<sys/syslog.h>`, which upstream wasi-libc leaves out, and compiles musl's `syslog.c`. `<paths.h>` is unchanged musl.
- `libc-top-half/musl/include/grp.h`: hides `fgetgrent` and `putgrent`, which read and write group files Waffle does not have.
- `libc-top-half/musl/include/time.h`: declares `tzset`, `tzname`, `daylight` and `timezone`.
- `libc-top-half/musl/include/unistd.h`: declares `chown`, `fchown`, `lchown` and `fchownat` so portable callers compile.
- `libc-top-half/musl/src/time/__tz.c`: upstream wasi-libc compiles out musl's timezone loader and only has UTC. The patch defines `tzname` as `{"UTC", "UTC"}`, `daylight` and `timezone` as 0, and an empty `tzset`.
- `libc-top-half/musl/src/misc/syslog.c`: without a syslog daemon there is no socket to send to, so every message takes musl's undelivered path. `LOG_CONS` writes to `/dev/console` and `LOG_PERROR` copies the message to stderr in musl's format. `LOG_PID` uses `getpid` through a weak reference and omits the pid when nothing provides it. Locks use wasi-libc's `WEAK_LOCK`.
- `libc-top-half/musl/src/stdio/setvbuf.c`: `_IOLBF` or `_IOFBF` without a buffer gives stderr a static one, as glibc does, unless stderr was made unbuffered or written to before. Upstream returns 0 and leaves stderr unbuffered, because it has no buffer of its own.

These files created by the patch are original Waffle code:

- `libc-bottom-half/sources/waffle_group.c`: a minimal lookup stub, not a group database. It knows one fixed group, gid 1000 named `user`, with no supplementary members, and reads no files. `getgrgid`, `getgrnam`, their `_r` forms, `getgrent`, `setgrent`, `endgrent` and `getgrouplist` answer from it. `setgroups` and `initgroups` fail with `EPERM`, as for any unprivileged Linux user. The principal's ids move to one shared definition when `stat` reports inode owners.
- `libc-bottom-half/headers/private/wasi/waffle_locks.h`, `libc-bottom-half/sources/__waffle_locks_default.c` and `libc-bottom-half/sources/flock.c`: the lock hooks `__waffle_fd_lock` and `__waffle_flock`, their weak `ENOTSUP` defaults, and `flock`, which upstream does not build. Without `waffle-locks.o` a program keeps upstream's `ENOTSUP` for record locks, gets `ENOTSUP` from `flock`, and imports nothing from `runtime_fs`.
- `libc-bottom-half/sources/waffle-locks.c`: the opt-in object. It calls `runtime_fs.fd_lock` and `runtime_fs.fd_flock` (see [Advisory file locks](host-abi.md#advisory-file-locks)) and, as on Linux, leaves a free `F_GETLK` range unchanged except for `l_type`.
- `libc-bottom-half/sources/waffle_chown.c`: `chown`, `fchown`, `lchown` and `fchownat` check ownership after looking up the file. If both IDs are `-1`, the call succeeds. Otherwise the caller must own the file and leave both owner and group unchanged, or the call fails with `EPERM`. `fchownat` first rejects flag bits other than `AT_SYMLINK_NOFOLLOW` and `AT_EMPTY_PATH` with `EINVAL`.

The fixture `packages/waffle/tests/fixtures/libc-posix-wiring.c` and its shared helpers in `libc-fixture.h` are original Waffle tests.

## POSIX signals in the shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `signals`, pinned by `packages/waffle/scripts/wasi-libc.json`) changes [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (for wasi-sdk 35.0; wasi-libc is Apache-2.0 with LLVM Exception / MIT, its musl tree MIT).

Adapted upstream files:

- `libc-top-half/musl/include/{signal.h,unistd.h}`: drops the `_WASI_EMULATED_SIGNAL` `#error` and declares `sigaction`, `sigprocmask`, `pthread_sigmask`, `sigpending`, `sigsuspend`, `pause`, the `sigset_t` helpers, `siginfo_t` and `struct sigaction` for wasm32. `SIG_HOLD` and `sigevent` stay unavailable. In `waffle-v0.4.15`, [fork PR 27](https://github.com/waffle-computer/wasi-libc/pull/27) casts 0, -2, and -1 to the handler type for `SIG_DFL`, `SIG_IGN`, and `SIG_ERR`, respectively. This leaves table slot 1 free for a real handler.
- `libc-top-half/musl/arch/wasm32/bits/signal.h`: drops the same gate and defines musl's generic `SA_*` flag values.
- `libc-bottom-half/headers/public/__typedef_sigset_t.h`: musl's `sigset_t` layout in place of wasi-libc's `unsigned char` placeholder.
- `libc-top-half/musl/src/include/signal.h` and `src/internal/locale_impl.h`: remove the WASI guards around `__sigaction` and the hidden `__lctrans_cur`, which musl's `psignal` and `strsignal` need.
- `libc-top-half/musl/src/signal/psignal.c`: removes wasi-libc's `stderr` override, since `psignal` now builds as upstream musl wrote it.
- `libc-top-half/CMakeLists.txt`: compiles musl's `src/signal/{psignal,sigaddset,sigdelset,sigemptyset,sigfillset,sigismember,signal,sigprocmask}.c` and `src/string/strsignal.c` into `libc.a`. These sources are compiled from the pinned archive, not copied into this repository; only the three below change.
- `libc-top-half/musl/src/signal/{sigaddset,sigdelset,sigfillset}.c`: musl reserves signals 32 to 34 for its threads implementation; Waffle reserves only 32 and 33, and 34 is its `SIGRTMIN`. `sigaddset` and `sigdelset` accept 34, and `sigfillset` includes it.
- `libc-bottom-half/CMakeLists.txt` and `libc-bottom-half/signal/CMakeLists.txt`: build `sources/{waffle-abort.c,waffle-signal-ops.c,waffle-signal-dispatch.s,waffle-signal.c}` into `libc.a`, and `libwasi-emulated-signal.a` from an empty unit. The patch deletes wasi-libc's emulation in `libc-bottom-half/signal/signal.c`.
- `libc-bottom-half/sources/abort.c`: calls the weak `__waffle_abort` hook before trapping.
- `libc-bottom-half/cloudlibc/src/libc/{unistd/write.c,sys/uio/writev.c}`: call weak `__waffle_fork_check_pipe_landing(EPIPE)` on broken-pipe writes in Phase 1 fork child mode; `read`/`readv`/`ioctl` keep upstream behaviour with zero C-side signal dispatch hooks.

Original Waffle files:

- `libc-bottom-half/sources/waffle-abort.c`: `__waffle_abort` raises `SIGABRT` and then calls `runtime_proc.signal(SIGABRT, RP_SIGNAL_ABORT)`, which ends the process by `SIGABRT` without reading the handler, disposition or mask. It imports nothing else, so `abort()`-only commands never pull the signal dispatch export or `signal_mask`.
- `libc-bottom-half/headers/private/wasi/waffle_signal_modes.h`: the `runtime_proc.signal` mode numbers (`RP_SIGNAL_*`), shared by the signal, abort and fork sources.
- `libc-bottom-half/sources/waffle-signal-ops.c`: `pthread_sigmask`, `sigpending`, `raise`, `sigsuspend`, and `pause` over `runtime_proc.{signal,signal_mask,signal_pending,sigsuspend}` without pulling `claim_signal` or the dispatch export.
- `libc-bottom-half/sources/waffle-signal-dispatch.s`: exports `__waffle_signal_dispatch() -> i32` in its own archive member, anchored only when `sigaction()` or `signal()` is linked (`--gc-sections` clean). It lowers the stack pointer by 240 bytes around the dispatcher, because LLVM lets a function that calls nothing keep its locals up to that far below the stack pointer, and the host can deliver a signal inside such a function. Arrays of variable length and `alloca` can lie deeper and need a [compiler flag](cpp.md). It is assembly because in C the compiler decides when the pointer moves.
- `libc-bottom-half/sources/waffle-signal.c`: linearizable `sigaction` (`actions[_NSIG]` + `action_set[_NSIG]` under `sigaction_lock` and `RP_SIGNAL_CRITICAL_ENTER/EXIT` with full `(actions[sig], action_set[sig])` rollback on kernel error), host-invoked `__waffle_signal_dispatch_impl` reading the 24-byte `waffle_raw_siginfo` from `runtime_proc.claim_signal` and returning `RP_DISPATCH_RAN` with `RP_DISPATCH_SA_RESTART` for a restarting handler or `RP_DISPATCH_NO_RESTART` for a cancel that must end the call, `SA_NOCLDSTOP`/`SA_NOCLDWAIT` encoding on `SIGCHLD`, `RP_SIGMASK_NO_DISPATCH` prelude/epilogue mask updates, defensive null/sentinel handler guards, fork `+1` landing checks via weak `__waffle_fork_longjmp`, and hidden `__waffle_signal_defer_{enter,exit}` hooks for heap-buffered `sendmsg`/`recvmsg` cleanup.
- `libc-bottom-half/signal/empty.c`: an empty unit, so `-lwasi-emulated-signal` keeps resolving.
- `libc-bottom-half/sources/waffle-process.c` selects the archive hooks for the command profile, including the signal path for `abort`.

The two sentinels cannot be called. Waffle checks that the maximum length of each static command table leaves the two highest wasm32 indices unused, before and after optimization and after Wafflify.

`tests/fixtures/signal-guest.c`, `tests/fixtures/abort-guest.c` and the `runtimeProc` checks in `tools/program-build-tools.ts` are original Waffle code.

## Shared libc file modes

`waffle-computer/wasi-libc` (`waffle` branch, `posix-modes`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-wiring` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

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

`waffle-computer/wasi-libc` (`waffle` branch, `kernel-cwd`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-modes` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-bottom-half/sources/getcwd.c` asks the kernel in a program with `waffle-process.o`. A plain link keeps the name in libc.
- `libc-bottom-half/sources/{chdir,preopens}.c`: `chdir`, `fchdir` and `__wasilibc_resolve_paths` are weak on Preview 1, so `waffle-process.o` replaces them in either link order.
- `libc-bottom-half/sources/posix.c` and `at_fdcwd.c` pass on the original path when the kernel resolves it.
- `libc-top-half/musl/include/unistd.h`: exposes `int fchdir(int);` on WASI.

Original Waffle additions:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h` and `libc-bottom-half/sources/waffle-fs-hooks.c`: the weak declaration and the strong definition of `__waffle_getcwd_hook` over `runtime_fs.getcwd`.
- `libc-bottom-half/sources/waffle-process.c`: `chdir` and `fchdir` over the `runtime_fs` imports of the same names, and `__wasilibc_resolve_paths`, which sends absolute names with `AT_FDCWD` and leaves relative ones as they are.

## Shared libc process groups

`waffle-computer/wasi-libc` (`waffle` branch, `process-groups`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `kernel-cwd` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-top-half/musl/include/signal.h`: exposes `killpg(pid_t, int)` under `_XOPEN_SOURCE || _BSD_SOURCE || _GNU_SOURCE`.
- `libc-top-half/musl/include/unistd.h`: exposes `getpgrp`, `getpgid`, `setpgid`, `setsid` and `getsid` alongside `getpid` and `getppid`.

Original Waffle code:

- `libc-bottom-half/sources/waffle-process.c` (added by `process-descriptors.patch`): extends `kill(pid_t, int)` to route `pid == 0` and `pid < -1` through `runtime_proc.kill_group` (returning `ENOSYS` for `-1` and `ESRCH` for `INT_MIN`), dispatches fatal/handled self-group signals before returning, and adds `killpg`, `setsid`, `setpgid`, `getpgid`, `getsid` and `getpgrp` over `runtime_proc`.

## Shared libc TTY and PTY support

`waffle-computer/wasi-libc` (`waffle` branch, `tty`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `process-groups` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-bottom-half/headers/public/__header_fcntl.h` and `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: defines `O_NOCTTY` (`0x40000000`) and passes `__WAFFLE_OFLAGS_NOCTTY` (`16`) through `__waffle_path_open_hook`. The hook's answer is final, `ENOSYS` included; libc calls Preview 1 `__wasi_path_open` only when the hook is not linked or the open needs nothing from it.
- `libc-bottom-half/headers/public/__header_sys_ioctl.h` and `libc-bottom-half/cloudlibc/src/libc/sys/ioctl/ioctl.c`: defines `struct winsize` and Linux generic TTY ioctl constants alongside WASI `FIONREAD = 1` / `FIONBIO = 2`, dispatches TTY ioctls through weak `__waffle_tty_ioctl_hook`, translates `TIOCGPTPEER` flags, and falls back to stock WASI `FIONREAD` on `ENOTTY`/`ENOSYS`.
- `libc-top-half/CMakeLists.txt` and `libc-top-half/musl/include/{pty.h,stdlib.h,unistd.h}`: installs unmodified musl `termios.h`, `sys/termios.h` and `arch/generic/bits/termios.h`, compiles unmodified musl `src/termios/{cf*,tc*}.c` and `src/unistd/ctermid.c`, exposes `openpty` and `login_tty` in `<pty.h>` (leaving `forkpty` omitted), and exposes `posix_openpt`, `grantpt`, `unlockpt`, `ptsname(_r)`, `ttyname(_r)`, `tcgetpgrp` and `tcsetpgrp`.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_tty.h`, `libc-bottom-half/sources/waffle-tty.c` and `libc-bottom-half/sources/waffle-tty-hooks.c` (plus hidden link pointers in `sources/waffle-fs-hooks.c` and `sources/waffle-process.c`): weak/strong `runtime_proc.tty_*` hooks and POSIX wrappers (`posix_openpt`, `grantpt`, `unlockpt`, `ptsname(_r)`, `ttyname(_r)`, `tcgetpgrp`, `tcsetpgrp`, `tcdrain`, `tcgetwinsize`, `tcsetwinsize`, `openpty`, `login_tty`).

## POSIX spawn and exec in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `posix-spawn-exec`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `tty` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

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
  attributes. The kernel answers a failed start with its error, so libc has nothing to wait for
  or to reap. For bare names, `posix_spawnp` sends the
  caller's search path and `__waffle_spawnp_with_path` sends the supplied path in the same
  `searchPath` field. This lets a caller choose a search path without changing its own
  environment. `execvp` tries each candidate in libc through `execve`.

## Opt-in fork profile in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `fork-profile`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-spawn-exec` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-bottom-half/CMakeLists.txt`: compiles `sources/waffle-fork.c` with `-fvisibility=default -fno-lto -O2 -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false` and installs `lib/wasm32-wasip1/waffle-fork.o` alongside the other opt-in startup objects.
- `libc-bottom-half/cloudlibc/src/libc/stdlib/_Exit.c`: invokes the weak `__waffle_fork_try_exit(status)` hook before `__wasi_proc_exit(status)` so child-mode `_exit`/`_Exit` calls land back in the parent instead of calling Preview 1 `proc_exit`.
- `libc-top-half/musl/include/unistd.h`: under `#elif defined(_WAFFLE_FORK_PROFILE)`, enforces `#if !defined(__wasm_exception_handling__) || !defined(__WASM_EXCEPTIONS__)`, includes `<setjmp.h>`, declares `__waffle_fork_jb[2]`, `__waffle_fork_jb_free` and `__waffle_fork(int)`, and defines the single-call `fork()` GNU statement-expression macro with `__extension__`.

Original Waffle additions:

- `libc-bottom-half/headers/private/wasi/waffle_fork.h`: weak hook declarations (strong when `__WAFFLE_FORK_HOOKS_DEFINED` is set) for `__waffle_fork_longjmp`, `__waffle_fork_try_exit` and `__waffle_fork_is_child`.
- `libc-bottom-half/sources/waffle-fork.c`: implements `__waffle_fork_jb[2]`, `__waffle_fork_jb_free`, `__waffle_fork(int landed)`, `__waffle_fork_longjmp`, `__waffle_fork_try_exit`, `__waffle_fork_is_child`, and a hidden reference to `__waffle_abort` over `runtime_proc.{fork_begin,fork_exit,fork_restore}`.
- `libc-bottom-half/sources/waffle-process.c` (added by `process-descriptors.patch`): routes child-mode `kill(pid, sig)` for `pid == 0` or `pid == getpid()` through `raise(sig)` (returning `0` for signal `0`, `EINVAL` for invalid signals, and `EPERM` for other targets), and calls weak `__waffle_fork_longjmp()` immediately when `execve` receives `+1`.

`packages/waffle/tests/fixtures/libc-fork-s2q.c`, `libc-fork-start-command.c` and the `forkProfile` checks in `tools/program-build-tools.ts` are original Waffle code.

## POSIX sockets in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `sockets`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `fork-profile` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-bottom-half/headers/public/__struct_sockaddr_un.h`: adds `char sun_path[108]` to `struct sockaddr_un`.
- `libc-bottom-half/headers/public/__struct_sockaddr_storage.h`: widens `struct sockaddr_storage` to 128 bytes so it holds `sockaddr_un`, `sockaddr_in`, and `sockaddr_in6`.
- `libc-bottom-half/headers/public/__header_sys_socket.h` and `libc-top-half/musl/include/sys/socket.h`: expose POSIX socket constants (`MSG_DONTWAIT`, `MSG_NOSIGNAL`, `SOL_IP`/`SOL_TCP`/`SOL_UDP`/`SOL_IPV6`, `SOMAXCONN`, `SO_*`, `PF_UNIX`/`PF_LOCAL`/`AF_LOCAL`) and prototypes (`socket`, `socketpair`, `bind`, `listen`, `connect`, `getsockname`, `getpeername`, `setsockopt`, `sendto`, `recvfrom`, `sendmsg`, `recvmsg`) under `__wasip1__` while preserving WASI `SOCK_STREAM = 6`, `SHUT_RD = 1`, `MSG_PEEK = 1`, and `MSG_WAITALL = 2`.
- `libc-bottom-half/sources/accept-wasip1.c` and `libc-bottom-half/cloudlibc/src/libc/sys/socket/{getsockopt,recv,send,shutdown}.c`: mark the Preview 1 functions `__attribute__((__weak__))` so stock links continue calling `__wasi_sock_*` directly while `waffle-sockets.o` overrides them cleanly.
- `libc-bottom-half/CMakeLists.txt`: compiles `sources/__waffle_sockets_default.c` into Preview 1 `libc.a`, compiles `sources/waffle-sockets.c` with `-fvisibility=default -fno-lto -ffunction-sections`, and installs `lib/wasm32-wasip1/waffle-sockets.o`.

Original Waffle additions:

- `libc-bottom-half/sources/__waffle_sockets_default.c`: weak `ENOSYS`/`EOPNOTSUPP` defaults in `libc.a` for the 12 non-Preview-1 POSIX socket functions so pure WASI and Wasmtime binaries emit zero `runtime_net` imports.
- `libc-bottom-half/sources/waffle-sockets.c`: opt-in `waffle-sockets.o` translating C `sockaddr_in`/`sockaddr_in6`/`sockaddr_un`, `SOCK_STREAM (6) <-> wire (1)`, `SOL_SOCKET (0x7fffffff) <-> wire (1)`, `SO_TYPE -> SOCK_STREAM (6)`, `SO_PEERCRED`, and `sendmsg`/`recvmsg` (encoding `SCM_RIGHTS` control data and rejecting malformed control headers or unsupported control types with `EINVAL`. The kernel passes the files over Unix streams) over the 17 `runtime_net.*` host imports, with compile-time `_Static_assert`s covering layouts, alignment, and constants.

`packages/waffle/tests/fixtures/libc-sockets.c` and `libc-sockets-stock.c` are original Waffle code.

## POSIX resolver and timer stubs in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `posix-net-timers`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `sockets` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; musl MIT). Socket headers and weak socket defaults live in `sockets`.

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

`waffle-computer/wasi-libc` tag `waffle-v0.4.5` (`waffle` branch, fork pull requests 7 and 8, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `sockets` and `posix-net-timers` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac`, which vendors musl 1.2.6 (Apache-2.0 with LLVM Exception / MIT; musl MIT). Programs get it only by linking `waffle-sockets.o`; CPython does in `waffle-computer/build-recipes`.

Adapted upstream files:

- `libc-bottom-half/headers/public/__header_sys_socket.h`: `MSG_TRUNC` becomes `0x20`, the wire flag, instead of WASI's `RECV_DATA_TRUNCATED`; adds `SO_BROADCAST` (`6`).
- `libc-top-half/musl/src/network/res_msend.c`: closes descriptors with `__close_nocancel()` (`close()` before `waffle-v0.4.28`) instead of `__syscall(SYS_close)` and leaves out the TCP Fast Open branch.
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

`waffle-computer/wasi-libc` tag `waffle-v0.4.8` (`waffle` branch, fork pull request 9, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-spawn-exec` and `fork-profile` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-top-half/musl/include/spawn.h`: `POSIX_SPAWN_SETSCHEDPARAM` and `POSIX_SPAWN_SETSCHEDULER` move inside the guard that already hid `posix_spawnattr_{get,set}sched{policy,param}`. A program that tests the macros, such as CPython's `posixmodule.c`, then takes its no-scheduler branch instead of calling undeclared functions.
- `libc-top-half/musl/src/process/posix_spawnattr_setflags.c`: on Preview 1 the two scheduler bits are unknown flags and fail `EINVAL`.
- `libc-top-half/musl/src/thread/wasi-threads/pthread_atfork.c`: each pass walks the handler list from a fork-local cursor instead of moving the shared head, so a nonlocal jump out of `fork()` cannot make the next `fork()` skip newer prepare handlers. It takes `lock.h`'s `STRONG_LOCK`, a real lock on `wasm32-wasip1-threads`, from prepare to completion, even with no handler registered.

Original Waffle code changed: `libc-bottom-half/sources/waffle-process.c` hands `POSIX_SPAWN_SETPGROUP` and `POSIX_SPAWN_SETSID` to the kernel, which gives the child its session or group before the file actions run.

## Continuation fork in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.38` (`waffle` branch, fork pull requests 10 and 108, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on the `pthread_atfork` walk against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-top-half/musl/src/thread/wasi-threads/pthread_atfork.c` and `musl/src/internal/libc.h`: musl's single `__fork_handler(int)` becomes `__fork_prepare`, which returns the newest handler it ran, `__fork_unlock`, and `__fork_complete`, which runs parent or child handlers oldest first up to that handler. The registry lock is released before any parent or child handler runs, and a handler registered during `fork()` waits for the next one.
- `libc-top-half/CMakeLists.txt`: builds `pthread_atfork` into `libc.a` on both Preview 1 targets.
- `libc-bottom-half/CMakeLists.txt`: installs `lib/<target>/waffle-continuation-fork.o`, which `wasiSysrootOutputs` in `tools/wasi-libc-install.ts` lists.
- `libc-top-half/musl/include/unistd.h`: declares `fork()` under `_WAFFLE_CONTINUATION_FORK` and rejects selecting it together with `_WAFFLE_FORK_PROFILE`.

Original Waffle addition: `libc-bottom-half/sources/waffle-continuation-fork.c` defines `fork()` over `runtime_proc.fork_reserve`, `runtime_proc.signal`'s critical-section deferral, the `wafflify.suspend` intrinsic on a zeroed, 16-byte-aligned 64 KiB static arena, and `runtime_proc.fork_resume`. The built-in Preview 1 launcher serves [both fork imports](host-abi.md#continuation-fork) for eligible single-threaded commands. In threaded commands, `fork()` shares [the code around the copy](#threaded-calls-descriptor-lists-and-text-conversion) with `__waffle_fork_call`.

## FIFO creation in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.9` (`waffle` branch, fork pull requests 11 and 14, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `kernel-cwd` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-top-half/musl/include/sys/stat.h`: declares `mkfifo`, `mkfifoat`, `mknod` and `mknodat` on Preview 1.
- `libc-bottom-half/sources/posix.c`: `mkfifo` resolves its path as the other path calls do, from the kernel working directory when the profile is active.
- `libc-bottom-half/sources/at_fdcwd.c`: `mkfifoat`, `mknod` and `mknodat`. `mknod` is `mknodat(AT_FDCWD, ...)` as in musl; `S_IFIFO` creates a FIFO; type 0 or `S_IFREG` creates an empty regular file through `openat(O_CREAT|O_EXCL)` and `close`, so an existing entry fails `EEXIST`, as Linux creates one without opening it; a directory, device or socket type fails `EPERM`, and bits naming no type fail `EINVAL`, before the host is reached.
- `libc-bottom-half/CMakeLists.txt`: builds `sources/waffle_mkfifo.c`.

Original Waffle code:

- `libc-bottom-half/sources/waffle_mkfifo.c`: `__waffle_nocwd_mkfifoat` calls the weak `__waffle_path_mkfifo_hook` with `mode & 07777`, or fails `ENOSYS` when no hook is linked.
- `libc-bottom-half/sources/waffle-fs-hooks.c` and `headers/private/wasi/waffle_posix.h`: the hook over `runtime_fs.path_mkfifo`, so only a Waffle command link imports it.

The `fifo` case of `packages/waffle/tests/fixtures/posix-modes-guest.c` and the kernel's FIFO creation are original Waffle code.

## Empty pathnames in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.8` (`waffle` branch, fork pull request 13, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files: `libc-bottom-half/sources/chdir.c` (`__wasilibc_find_relpath_alloc`) and `libc-bottom-half/sources/preopens.c` (`__wasilibc_find_abspath`) fail an empty pathname with `ENOENT`. Upstream joined `""` to the working directory or turned it into a preopen's root, so `stat("")` and `open("")` named that directory, `mkdir("")` failed `EEXIST`, and `rmdir("")` removed the working directory.

## System information in shared libc

At wasi-libc revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac`, `libc-top-half/musl/src/conf/sysconf.c`
reports one CPU and `libc-top-half/musl/src/misc/uname.c` sets the release to `0.0.0`. Both now
call weak hooks so Waffle commands read the same values as [procfs](vfs.md#proc). The original
command profile in `libc-bottom-half/sources/waffle-fs-hooks.c` defines those hooks over
`runtime_fs.nprocessors` and `runtime_fs.uname_release`. The profile and the two musl callers
share the declarations in `libc-bottom-half/headers/private/wasi/waffle_posix.h`.
A plain Preview 1 link keeps the upstream CPU count and release.
`uname` names the system `Linux`, the node `localhost` and the version `#1 Waffle` in both links,
because programs and build scripts look for Linux there.

## Truncate and write intent in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.10` (`waffle` branch, fork pull requests 16 and 17, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-bottom-half/sources/truncate.c`: a negative length fails `EINVAL` before the path is looked up. Under the profile, `truncate` goes to the host by path and the host's answer is final; without the hook it opens the file for writing and calls `ftruncate`, as upstream does.
- `libc-bottom-half/sources/posix.c`: `__waffle_truncate` resolves the path as the other path calls do and calls the weak `__waffle_path_truncate_hook`.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: an open with `O_WRONLY` or `O_RDWR` goes through the `path_open_mode` hook with `__WAFFLE_OFLAGS_WRITE` (32), and when the hook runs its errno is final, `ENOSYS` included. Only an open the hook is not linked for, or that needs nothing from it, uses plain Preview 1 `path_open`.

Original Waffle code:

- `libc-bottom-half/sources/waffle-fs-hooks.c` and `headers/private/wasi/waffle_posix.h`: the truncate hook over `runtime_fs.path_truncate`, the `__WAFFLE_OFLAGS_WRITE` bit, and the rule that the open and truncate hooks' answers are final.

The host side is original Waffle code: the kernel's truncation by path, its refusal of write intent, and `stockRuntimeFs` in `tools/program-wasi-command.ts`, which serves both through Node's Preview 1. The `fifo` and `open-slash` cases of `packages/waffle/tests/fixtures/posix-modes-guest.c` compare them with Linux.

## Device numbers in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.11` (`waffle` branch, fork pull request 18, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream file:

- `libc-bottom-half/cloudlibc/src/libc/sys/stat/stat_impl.h`: `to_public_stat_ext` copies the record's `rdev` into `st_rdev` when `__WAFFLE_FILESTAT_EXT_RDEV` (16) is set, and leaves it 0 otherwise. GNU diffutils compares `st_rdev` to tell two character devices apart, so `cmp` no longer takes a terminal for `/dev/null`.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h` and `libc-bottom-half/sources/waffle-fs-hooks.c`: the 96-byte record with `rdev` at offset 88 and the `__WAFFLE_FILESTAT_EXT_RDEV` flag.

The host side is original Waffle code: the device numbers that the kernel reports for devices, pseudoterminals and terminal stdio. The `device-numbers` case of `packages/waffle/tests/fixtures/posix-modes-guest.c` compares them with Linux. This release's `ppoll.c` change, a pipe guess from the Preview 1 filetype, is gone since `waffle-v0.4.13`; see [Poll state in shared libc](#poll-state-in-shared-libc).

## Readdir types in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.12` (`waffle` branch, fork pull request 19, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause).

Adapted upstream file:

- `libc-bottom-half/cloudlibc/src/libc/dirent/readdir.c`: upstream copied the Preview 1 filetype into `d_type` and asserted that `DT_FIFO` equals `SOCKET_STREAM`, so a stream socket's entry read as a FIFO. The Preview 1 path now maps `SOCKET_DGRAM` and `SOCKET_STREAM` to `DT_SOCK`, and stats an entry whose type is unknown, as it already stat'd one with no inode number. Preview 1 has no FIFO filetype, so a FIFO's entry comes as unknown and takes `DT_FIFO` from the extended filestat. An entry with a known type is never stat'd. When the stat fails, an entry the host gave an inode number is still returned, as `DT_UNKNOWN`, with `errno` restored; upstream skipped it on `ENOENT` and left `ENOENT` set, or ended the listing on any other error. An entry with no inode number keeps upstream's skip on `ENOENT`, with `errno` restored. The `DT_` values are unchanged.

The host side is original Waffle code: the kernel lists a FIFO as `UNKNOWN`, as its filestat does. The `readdir-types` case of `packages/waffle/tests/fixtures/posix-modes-guest.c` checks a regular file, a FIFO and a bound Unix socket side by side through `readdir` and `lstat`, and prints the same lines natively on Linux.

## Vectored and positional writes

In `waffle-v0.4.14`, the Preview 1 paths under `libc-bottom-half/cloudlibc/src/libc` adapt
wasi-libc revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (cloudlibc BSD-2-Clause).
`sys/uio/writev.c` rejects counts above `IOV_MAX` before inspecting the vectors. If they contain
no bytes, it checks the descriptor type and write rights with `fd_fdstat_get`. This avoids
sending an empty message on a shut socket. For `ENOTCAPABLE`, `unistd/pwrite.c` and
`sys/uio/pwritev.c` check seek rights first so a pipe reports `ESPIPE` before a write access
error. The socket cases in `libc-socket-poll.c` compare the return value and signal count with Linux.

## Poll state in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.38` (`waffle` branch, fork pull requests 22, 24 and 109, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause).

Adapted upstream files:

- `libc-bottom-half/headers/public/__header_poll.h` documents the two link profiles. In the command profile, `libc-bottom-half/sources/ppoll.c` requests `FD_STATE` for an entry with no directional interest. Plain links keep the upstream behavior.
- `libc-bottom-half/sources/ppoll.c`: an fd event whose `eventrwflags` carry `__WAFFLE_EVENTRWFLAGS_REVENTS` holds the descriptor's poll state in Linux's bits shifted left by 8 (see [Poll state](host-abi.md#poll-state)). `poll` copies that state into `revents`, masked to the requested events plus `POLLERR`, `POLLHUP` and `POLLNVAL` as Linux masks it, and keeps `POLLOUT` beside `POLLHUP`. An unmarked event, a stock Preview 1 host's, keeps upstream's mapping, including its rule that `POLLHUP` clears `POLLWRNORM`. The v0.4.11 guess that read an unknown Preview 1 filetype as a pipe is deleted.
- `libc-bottom-half/cloudlibc/src/libc/sys/select/pselect.c`: a descriptor in the read set is ready on `POLLRDNORM`, `POLLHUP` or `POLLERR`, and one in the write set on `POLLWRNORM` or `POLLERR`, as `POLLIN_SET` and `POLLOUT_SET` in Linux's `fs/select.c` count them; upstream read only `POLLRDNORM` and `POLLWRNORM`. The command profile validates exception-only descriptors before removing them from the wait. When no descriptors or timeout remain, the wait stays interruptible through the profile’s pause hook. This applies on every host, so under a stock host an errored descriptor is now readable and writable.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h` declares the `__WAFFLE_EVENTRWFLAGS_*` bits and optional hooks. `libc-bottom-half/sources/waffle-fs-hooks.c` supplies the poll and pause hooks together.

Both calls use the heap for [long descriptor lists](#threaded-calls-descriptor-lists-and-text-conversion). They free the lists before acting on cancellation.

The host side is original Waffle code: the kernel computes readiness in `crates/kernel/core/src/ready.rs`. The `poll-hangups` and `fifo-peers` cases of `packages/waffle/tests/fixtures/posix-modes-guest.c` and the pipe poll case of `packages/waffle/tests/fixtures/libc-process.c` compare the reported bits with Linux.

## Emulated mman controls in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.38` (`waffle` branch, fork pull requests 41 and 111, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT).

Adapted upstream file:

- `libc-bottom-half/mman/mman.c`: private mappings still take memory from `posix_memalign` and read their file once. `MAP_SHARED` asks the kernel through `runtime_fs.mmap_shared`. When nothing can be shared, a reader gets a private copy, and a writable mapping of a file fails. The file also implements `mremap`, `msync`, `madvise`, `posix_madvise`, `mlock` and `munlock`. `msync` validates flags, alignment and mapped ranges, exchanges the changes of shared mappings, and answers `ENOTSUP` to `MS_INVALIDATE` on a private copy of a shared file. `madvise` zeros private anonymous mappings on `MADV_DONTNEED` and returns `ENOTSUP` for file-backed ones. `posix_madvise` preserves bytes and `errno`, and returns error numbers directly. `mlock` and `munlock` return `-1` with `ENOSYS`.

Original Waffle code:

- `libc-bottom-half/mman/shared.h` and `libc-bottom-half/mman/unmap.h` keep the requests and copies of shared mappings and call the kernel.

## Load averages, interfaces and nice values

[Waffle libc 0.4.33](https://github.com/waffle-computer/wasi-libc/tree/fa7cdac81b02d9df48e5ca51272689d022349482)
adapts musl in [WebAssembly/wasi-libc at 1b72a152](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac).
Under `libc-top-half/musl/`, `src/legacy/getloadavg.c` checks for a failed `sysinfo`
before writing any averages because the process profile is optional.
The headers `include/stdlib.h`, `include/net/if.h` and `include/sys/resource.h` expose
the Preview 1 calls and constants. Interface name and index conversion stays unavailable.

The fork supplies two original adapters. In `libc-bottom-half/sources/`, `waffle-ifaddrs.c`
describes the guest loopback link. `__waffle_sockets_default.c` frees the list and supplies
the weak fallback for programs without the sockets profile.
`libc-top-half/musl/src/sched/waffle_priority.c` reuses the scheduler's ID checks and
keeps the nice value at zero because the browser schedules the threads.

## Signal delivery across libc locks

[Waffle libc 0.4.38](https://github.com/waffle-computer/wasi-libc/tree/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc)
adapts [WebAssembly/wasi-libc at 1b72a152](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac).
A handler that calls `close` during another `close` can otherwise wait forever on its own thread's lock.

- `libc-bottom-half/sources/{preopens,chdir,getcwd}.c` protect descriptor and working directory updates.
  `dlmalloc/src/dlmalloc.c` protects the default allocator, which path lookup can enter.
- Under `libc-top-half/musl/src/thread/`, `wasi-threads/{pthread_create,pthread_name_np}.c`
  and `common/pthread_key_create.c` protect thread creation, name access and the list walk during key deletion.
- The fork's own `libc-top-half/headers/private/wasi/waffle_signal_lock.h` and
  `libc-bottom-half/sources/waffle-signal.c` track nested sections per thread and retry deferred
  delivery after the outermost unlock. In the same directory, `waffle-fork-state.c`
  refuses both threaded fork calls in a handler before taking locks or invoking prepare callbacks.

The kernel's pthread runner compiles the fork's original `scripts/signal-locks.c` directly from
the verified source archive and compares both modes with Linux.

## Start records and Linux answers in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, fork pull requests 81 to 103 and 105, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-top-half/musl/src/process/system.c`: `system` reaches `posix_spawn` and `waitpid` weakly, so `libc.a` links without `waffle-process.o`. Without that object it fails with `ENOSYS`, and `system(NULL)` returns 0.
- `libc-top-half/musl/src/string/stpcpy.c`: finds the length first and copies 16 bytes at a time. Every program copies its arguments and environment as it starts.
- `libc-top-half/musl/src/thread/common/__timedwait.c`: a cancel ends the wait of `sem_wait`, `pthread_cond_wait` and `pthread_join`.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: in a program with `waffle-process.o` an open no longer asks `fd_fdstat_get` for the rights of the directory. The kernel looks at the directory itself.
- `libc-bottom-half/sources/isatty.c`: `isatty` asks the terminal for its settings, so it is 0 with `EIO` after a hang-up. Stdio keeps upstream's check of the file type.
- `libc-bottom-half/cloudlibc/src/common/clock.h`, `cloudlibc/src/libc/time/clock_nanosleep.c` and `headers/public/__header_time.h`: `CLOCK_PROCESS_CPUTIME_ID` and `CLOCK_THREAD_CPUTIME_ID` are the clocks 2 and 3 of Preview 1. `clock_nanosleep` refuses the first with `ENOTSUP` and the second with `EINVAL`.
- `libc-top-half/musl/src/{time/clock_getcpuclockid,thread/common/pthread_getcpuclockid}.c` and `musl/include/{time,unistd}.h`: a process and a thread get only the clock of their own time.
- `libc-bottom-half/clocks/{clock,times,getrusage}.c`: count the CPU time of the process instead of the time since its start. `times` counts 100 ticks a second.
- `libc-top-half/musl/src/conf/sysconf.c`: in a program with `waffle-process.o`, `_SC_PHYS_PAGES` and `_SC_AVPHYS_PAGES` come from `runtime_fs.sysinfo` and `_SC_CHILD_MAX` from `RLIMIT_NPROC`. Without the object they are -1. `_SC_THREAD_KEYS_MAX` is 128 in both links. `_SC_MINSIGSTKSZ` and `_SC_SIGSTKSZ` are -1. Upstream returned internal numbers of its table for the page counts and stack sizes.
- `libc-top-half/CMakeLists.txt`: builds `clock_getcpuclockid.c` and installs musl's unchanged `<sys/inotify.h>`.
- `libc-top-half/musl/src/misc/lockf.c` and `musl/include/{fcntl,unistd}.h`: `lockf` for Preview 1. `F_TEST` leaves out musl's comparison with `getpid()`, because `F_GETLK` never reports the caller's own lock.
- `libc-top-half/musl/src/legacy/err.c`, `src/internal/libc.c` and `include/{stdlib,unistd}.h`: the functions of `<err.h>` are linked and keep the caller's `errno`. `qsort_r` and `getdomainname` are declared.
- `libc-bottom-half/headers/public/__struct_dirent.h` and `cloudlibc/src/libc/dirent/{fdopendir,readdir,scandirat}.c`: `d_name` has 256 bytes on Preview 1. A longer name from another host still arrives whole.
- `libc-top-half/musl/src/time/{strftime,wcsftime}.c` and `time_impl.h`: formats are read as glibc does, and what isn't known is copied.
- `libc-top-half/musl/src/time/__tz.c`: a rule in `TZ` takes hours from -167 to 167, and zone files of version 4 are read.
- `libc-top-half/musl/src/ctype/{casemap.h,iswlower.c}` and `src/regex/{fnmatch.c,tre.h}`: `ß` stays as it is in upper case. `fnmatch` and `regcomp` still match it with `ẞ` when case is ignored.
- `libc-top-half/musl/src/misc/getopt.c`: one scanner for `getopt`, `getopt_long` and `getopt_long_only`, with glibc's order and messages. It replaces `getopt_long.c`.
- `libc-top-half/musl/src/stdio/{__fdopen,stdin,stdout}.c` and `src/internal/stdio_impl.h`: buffers of 4,096 bytes instead of `BUFSIZ`.
- `libc-top-half/musl/src/stdio/{__stdio_exit,__stdio_write,__stdout_write,__towrite,fclose,fflush,freopen,ofl,setvbuf}.c`: a full buffer goes out by itself, `stdout` looks for a terminal before its first output, and `fflush` keeps the unread input of a pipe. `__stdio_dispatch_write.c` is gone.
- `libc-top-half/musl/src/conf/{fpathconf,sysconf}.c` and `include/{limits,sys/param}.h`: glibc's answers for transfer sizes and links, and the kernel's limit for `_SC_ARG_MAX`. `ARG_MAX` and `NCARGS` are gone.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: `__wasilibc_nocwd_openat_nomode` creates files with 0666 and the umask.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_start.h`: the records that `execve` and `posix_spawn` hand to the kernel ([contract](host-abi.md#start-records)). They replace JSON.
- `libc-bottom-half/sources/waffle-inotify.c`: the four calls of `<sys/inotify.h>` over `runtime_fs.inotify_*`.
- `libc-bottom-half/headers/private/wasi/waffle_limits.h`: a copy of this repository's [`waffle_limits.h`](../packages/waffle/kernel/abi/generated/waffle_limits.h).
- `libc-bottom-half/sources/{command-args,progname,__main_void}.c` and `headers/private/wasi/command-args.h`: read the arguments once and set the program's name before its constructors run.
- `libc-bottom-half/sources/waffle-process.c`: `execvp`, `execvpe` and `execlp` give a file without a known format to `/bin/sh`.
- `libc-bottom-half/sources/{waffle-process,waffle-signal-ops}.c`: the waits take `__WALL`, `waitid` refuses unknown options, and `raise(0)` returns 0.
- `libc-bottom-half/sources/waffle-process.c`: `wait3` and `wait4` report the time that `runtime_proc.waitid` gives with `WUSAGE`.
- `libc-bottom-half/clocks/children-time.h` and `libc-bottom-half/sources/waffle-process.c`: `times` and `getrusage(RUSAGE_CHILDREN)` ask `runtime_proc.children_cpu_time` for the time of the children that were waited for.
- `libc-bottom-half/cloudlibc/src/libc/time/CLOCK_{PROCESS,THREAD}_CPUTIME_ID.c`: the two clocks.
- `libc-bottom-half/sources/waffle-continuation-fork.c`: without threads, `vfork` tells the kernel that the child borrows the memory of its parent.
- `libc-bottom-half/headers/private/wasi/waffle_vfork.h` and `libc-bottom-half/sources/{waffle-continuation-fork,waffle-signal,waffle_rlimit}.c`: that child shares its parent's memory, so `vfork` notes the parent's signal actions and stack limits and puts them back before the parent goes on.

## Threaded calls, descriptor lists and text conversion

[Waffle libc 0.4.38](https://github.com/waffle-computer/wasi-libc/tree/03983f4f5029a320ddd7d8fb89cf951e2ce93cdc)
adapts [WebAssembly/wasi-libc at 1b72a152](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac)
in pull requests 104 and 106 through 110.

- `dlmalloc/src/dlmalloc.c` selects dlmalloc's external lock option on targets with Wasm
  atomics. The Waffle implementation in `dlmalloc/src/sleeping_lock.h` waits on a futex
  after a short spin. It must still lock while the last exiting thread frees its stack.
- `libc-top-half/musl/src/locale/iconv.c` stops at an unrepresentable character with
  `EILSEQ` so the caller can retry without losing text. It distinguishes CP932 from Shift JIS.
  The new `libc-top-half/musl/src/locale/cp932.h` holds the NEC and IBM mappings. The private range and
  NEC's alternative numbering of IBM characters are computed in `iconv.c`.
- `libc-top-half/musl/src/thread/wasi-threads/pthread_create.c` shares its start record
  through `libc-top-half/musl/src/internal/wasi_start_args.h` so a child can enter through
  `wasi_thread_start`. `CMakeLists.txt` and `libc-bottom-half/CMakeLists.txt` put the two new
  objects last in the threads archive to preserve weak references in other programs.
  `libc-top-half/CMakeLists.txt` and `libc-top-half/musl/src/thread/common/sem_open.c`
  update comments about the callers of the fork handlers and semaphore lock.
- `libc-bottom-half/sources/ppoll.c` and `libc-bottom-half/cloudlibc/src/libc/sys/select/pselect.c`
  allocate lists longer than eight entries on the heap to protect small thread stacks.
  Both free the lists before acting on cancellation.
- `libc-top-half/musl/src/internal/stdio_impl.h` and `libc-top-half/musl/src/stdio/{ungetc,__toread,fflush}.c`
  mark input consisting only of pushed bytes. If a seek would go before the start of a file
  at position zero, `fflush` drops those bytes and keeps the seek error.

The child call is original Waffle code. Under `libc-bottom-half/`,
`headers/public/wasi/waffle_fork_call.h` declares it and `sources/waffle-fork-call.c`
starts the child through [`runtime_proc.fork_call`](host-abi.md#a-child-that-begins-in-a-function).
It shares the handlers, signal deferral and lock handling of `sources/waffle-continuation-fork.c`
through `headers/private/wasi/waffle_fork_state.h` and `sources/waffle-fork-state.c`.
In the child of either threaded fork call, `waffle-fork-state.c` releases the stream locks
that other threads held in the parent.

## Named semaphores in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.38` (`waffle` branch, fork pull requests 72 and 108, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/1b72a152edb329d7b8400d03d5db85ede3dd13ac) at revision `1b72a152edb329d7b8400d03d5db85ede3dd13ac` (musl, MIT).

Adapted upstream files:

- `libc-top-half/musl/src/thread/common/sem_open.c`: keeps musl's steps but attaches the file through `runtime_fs.sem_attach` instead of mapping it, because two processes share no memory to wait on. It also holds the list of open semaphores, the named waits and `sem_close`. Upstream's WASI build returns `NULL` and sets no error.
- `libc-top-half/musl/src/thread/common/sem_unlink.c`: removes glibc's file name, `/dev/shm/sem.NAME`. Upstream leaves this file out of WASI builds.
- `libc-top-half/musl/src/thread/common/{sem_post,sem_timedwait,sem_trywait,sem_getvalue}.c`: branch to the named functions when the `sem_t` carries `sem_open`'s mark.
- `libc-top-half/musl/{include/limits.h,src/conf/sysconf.c}`: `SEM_NSEMS_MAX` is 4,096 on Preview 1, and `sysconf` reports both semaphore limits.

In the threads build, `libc-bottom-half/sources/waffle-fork-state.c` locks the semaphore list during either kind of fork so the child sees a complete list.

The kernel half (`runtime_fs.sem_*`, [contract](host-abi.md#named-semaphores)) and the libc header `waffle_sem_named.h` are original Waffle code.

## Open POSIX tests

`packages/waffle/tests/pthread-conformance/vendor/open-posix/` copies programs from the Open POSIX Test Suite's `conformance/interfaces/pthread_*` and `sem_*` directories, with `include/posixtest.h` and the `pthread_kill` copies of `testfrmw.c` and `testfrmw.h`. The pthread conformance runner builds each one natively as the Linux oracle and for Wasm. Three local changes: thread start routines, cleanup handlers and signal handlers defined with an empty parameter list get their real parameters, because Wasm traps on an indirect call whose signature does not match; the 22 semaphore programs that build a name in 20 bytes get 50, because a long test name or process id overflows 20; and the five semaphore programs with a fixed name add their process id to it, because native runs on one machine would share it.

The directory's `README.md` maps each file to its upstream path, and its `COPYING` is the suite's licence, GPL-2.0, from the same revision.
