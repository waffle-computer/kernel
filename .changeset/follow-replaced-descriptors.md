---
"@waffle-os/runtime": patch
---

A descriptor call no longer fails when another thread replaces the descriptor, for example with `dup2`, at the same moment. `dup`, `dup2`, `F_DUPFD`, `F_SETFD`, `F_SETFL`, `fd_renumber`, rights changes, `fd_reopen`, `runtime_proc.read` and `write`, and the eventfd, timerfd, signalfd and epoll calls could return `EBADF` or `ESTALE` then. They now act on the descriptor's new file.
