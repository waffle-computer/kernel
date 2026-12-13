# Procfs follow-ups

Approved on 2026-12-11. The procfs work covers the kernel and its guest tests.

The kernel exposes per-task names and numeric task paths (#1552). It reports live memory
reservations in `meminfo` (#1551). The `procfs-*.test.ts` suites under `packages/waffle/tests`
cover descriptor links, exit and reap, terminal state, CPU accounting, thread counts, fork
start times and machine-wide files.

## Thread names through libc

`runtime_proc.thread_id()` returns the caller's public task ID. For a peer,
`runtime_proc.thread_id_of` resolves a local thread number in the caller's current image
(#1558). A local `wasi.thread-spawn` result can name a different task in procfs. The public
ID selects the same task at `/proc/<tid>` and `/proc/<pid>/task/<tid>`. Procfs checks that
the task still exists when the caller uses the path.

[wasi-libc #33](https://github.com/waffle-computer/wasi-libc/pull/33) added
`pthread_setname_np` and `pthread_getname_np` in source. The optional
`libwaffle-pthread-names.a` links alongside `waffle-process.o` on `wasm32-wasip1-threads`.
The wrappers use [`gettid()`](https://github.com/waffle-computer/wasi-libc/pull/31) for self
and the peer query for other threads. Both the archive and libc's `gettid()` are unreleased.
The [kernel pin](../packages/waffle/scripts/wasi-libc.json) remains at `waffle-v0.4.17`,
which includes neither. Stock links omit the archive.

The [libc host requirements](https://github.com/waffle-computer/wasi-libc/blob/64554d60f7537f0fc7e37e8435647e714d536f21/README.md#L15)
apply even to self-only programs. The host must support the query and keep the root, mounts,
preopens and shared descriptors routing `/proc/self/task/<tid>/comm` to real procfs through
close. A redirected ordinary file can accept a write or return plausible bytes. An import
list alone cannot establish eligibility. If the host cannot guarantee the route, omit the
archive and refuse programs linked with it.

Only controlled fixtures with a fixed root and no child process launch or exec were qualified.
The Linux comparison in [pthread-names.c](https://github.com/waffle-computer/wasi-libc/blob/64554d60f7537f0fc7e37e8435647e714d536f21/scripts/pthread-names.c)
covered self and peer naming, nested creation, leader isolation and exit on controlled hosts.
For an exited joinable thread Waffle returned `ESRCH`. Linux allowed `ENOENT` or `ESRCH`.
When a future pin includes the archive, run that fixture only on hosts that meet these conditions.

## CPU details

`/proc/cpuinfo` emits one `processor` line per CPU. Browsers expose a count. Vendor, model,
cache and flags remain absent. Revisit a field when a program needs it and a source exists.

## Upstream process tools

The [current commands](../packages/procps/docs/compatibility.md) use a process snapshot.
They reject `ps -t` and `ps -o tty`. Keep procps-ng 4.0.7 as the Linux reference. Native
`ps` and `pgrep` ran on a synthetic process tree. Both guest builds stopped during compilation
with WASI SDK 34 and the pinned libc.

- The pin lacks `sys/sysmacros.h`. [wasi-libc #34](https://github.com/waffle-computer/wasi-libc/pull/34)
  added it in source. Other build blockers include `CLOCK_BOOTTIME`, `O_PATH`, `utmp.h`,
  real-time signal bounds and `RLIM_INFINITY`.
- Upstream defines a private `opendirat` that conflicts with the SDK declaration. The
  `pgrep` source still compiles Linux syscall and `sigqueue` paths with pidwait disabled.
  Snapshot `75585684` selects `CLOCK_MONOTONIC` but its `O_NORW` fallback is also unavailable.
- Field 25 of `/proc/<pid>/stat` carries a 64-bit RSS limit. The 4.0.7 parser reads it with
  `%lu` into a 32-bit `unsigned long` on wasm32. In a conversion probe the unlimited value
  and a finite limit of 4294967295 bytes became indistinguishable. Upstream must preserve the width
  from parsing through display. Changing only the infinity constant cannot recover the discarded bits.

Compare real guest output against Linux on matching trees, including `ps -ef`, selected
columns, `pgrep -f` and `ps -t pts/0` before and after terminal detach. A probe that reads
procfs cannot establish command parity. The independent Toybox `ps` and `top -b -n1`
build also stops at a shared header that includes `sys/mount.h`. Keep the current package
until the guest commands pass and `pkill` preserves delegated signal authority.
