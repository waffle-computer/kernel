# Procfs follow-ups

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
The archive is unreleased and absent from the [pinned sysroots](../packages/waffle/scripts/wasi-libc.json)
at `waffle-v0.4.17`. Stock links omit it.

The wrappers use `gettid()` for self and the peer query for other threads.
Even a self-only caller needs a trusted route. The host must support the peer query and keep
`/proc/self/task/<tid>/comm` on the real procfs through close. Check the root, mounts,
preopens and inherited descriptors at launch, spawn and exec. Every thread sharing the table
must preserve the selected directory and the open descriptor. A redirected ordinary file can
accept a write or return plausible bytes. If the host cannot guarantee the route, omit the
archive and refuse programs linked with it. An import list alone cannot establish eligibility.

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
  from parsing through display. Changing only the infinity constant loses the same information.

Compare real guest output against Linux on matching trees, including `ps -ef`, selected
columns, `pgrep -f` and `ps -t pts/0` before and after terminal detach. A probe that reads
procfs cannot establish command parity. The independent Toybox `ps` and `top -b -n1`
build also stops at a shared header that includes `sys/mount.h`. Keep the current package
until the guest commands pass and `pkill` preserves delegated signal authority.
