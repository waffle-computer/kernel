---
"@waffle-os/runtime": patch
---

devfs now has Linux's `/dev/fd`, `/dev/stdin`, `/dev/stdout` and `/dev/stderr` symlinks into `/proc/self/fd`, and `readlink("/proc/<pid>/fd/N")` returns the text Linux prints: `/dev/pts/N`, `/dev/ptmx`, `/dev/tty`, `pipe:[N]`, `socket:[N]`, `anon_inode:[eventfd]` and its siblings, device names, and the open file's path (or ` (deleted)`). `/proc/<pid>/cwd` and `/proc/<pid>/root` are new, and pipes and sockets report a non-zero `st_ino` that both pipe ends share. `stat` and `access` of a descriptor name, spelled out or reached through a symlink such as one to `/dev/stdout`, reach the caller's own descriptor; `access` checks the permission its inode grants.
