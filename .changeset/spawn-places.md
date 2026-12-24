---
"@waffle-os/runtime": patch
---

`posix_spawn` can start a program in a new session or in another process group, once the program is built with a C library that asks for it. An open action of `posix_spawn` follows all flags of `open` now. Before, one with `O_PATH` could empty or make a file, and `O_NOFOLLOW` followed the link. When `posix_spawnp` finds no program along `PATH`, it reports the error that Linux reports: a file as the first entry no longer hides that the command is missing. It also goes on to the next entry after a script whose interpreter is missing or may not run.
