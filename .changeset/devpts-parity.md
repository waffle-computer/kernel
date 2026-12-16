---
"@waffle-os/runtime": patch
---

Pseudoterminals match a Linux devpts mount. Opening a locked slave or calling `TIOCGPTPEER` on a locked pair fails with `EIO`, and `TIOCGPTLCK` reads the lock. `/dev/pts` lists `ptmx` and every allocated pair, and `/dev/pts/ptmx` is a root-only clone of `/dev/ptmx`. Slaves, `/dev/ptmx` and `/dev/tty` belong to the tty group (gid 5), slaves start at mode `0620`, and a slave's owner can change its mode with `chmod` or `fchmod`.
