# Procfs qualification

## Upstream process tools

Rebuild procps-ng 4.0.7 against the [pinned libc](../packages/waffle/scripts/wasi-libc.json).
Recheck `CLOCK_BOOTTIME`, `O_PATH`, `utmp.h`, real-time signal bounds and
`RLIM_INFINITY`. Disabling pidwait still leaves Linux syscall and `sigqueue` paths in
`pgrep`. Snapshot `75585684` uses an unavailable `O_NORW` fallback. Toybox gates
`sys/statfs.h`, `mntent.h`, `sys/inotify.h` and `sys/xattr.h` on `__linux__`.

Preserve the 64-bit RSS limit in stat field 25 through parsing and display. On
wasm32, `%lu` collapses infinity and 4294967295 bytes. Compare guest and Linux
`ps -ef`, selected columns, `pgrep -f` and `ps -t pts/0` before and after detach
on matching trees. Verify that `pkill` preserves delegated signal authority.
