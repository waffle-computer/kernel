# Procfs qualification

## Thread names through libc

Qualify `pthread_setname_np` and `pthread_getname_np` with the optional
`libwaffle-pthread-names.a` and `waffle-process.o` on `wasm32-wasip1-threads`.
Use `gettid()` for self and `runtime_proc.thread_id_of` for a peer. A local
thread number can identify a different task in procfs.

Verify that roots, mounts, preopens and shared descriptors keep
`/proc/self/task/<tid>/comm` on real procfs through close. An ordinary file
could accept the write. Omit the archive and refuse linked programs on hosts
that cannot guarantee this route. The [Linux comparison](https://github.com/waffle-computer/wasi-libc/blob/64554d60f7537f0fc7e37e8435647e714d536f21/scripts/pthread-names.c)
covered self, peer, nested creation, leader isolation and exit only with a fixed
root and no child launch or exec. Check these constraints before expanding coverage.

## Upstream process tools

Rebuild procps-ng 4.0.7 against the [pinned libc](../packages/waffle/scripts/wasi-libc.json).
Recheck `CLOCK_BOOTTIME`, `O_PATH`, `utmp.h`, real-time signal bounds and
`RLIM_INFINITY`. Its private `opendirat` conflicts with the SDK. Disabling pidwait
still leaves Linux syscall and `sigqueue` paths in `pgrep`. Snapshot `75585684`
uses an unavailable `O_NORW` fallback. Toybox `ps` and `top -b -n1` need `sys/mount.h`.

Preserve the 64-bit RSS limit in stat field 25 through parsing and display. On
wasm32, `%lu` collapses infinity and 4294967295 bytes. Compare guest and Linux
`ps -ef`, selected columns, `pgrep -f` and `ps -t pts/0` before and after detach
on matching trees. Keep the current commands until these pass and `pkill`
preserves delegated signal authority.
