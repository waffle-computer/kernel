---
"@waffle-os/runtime": patch
---

A program that imports one of these old calls of `runtime_proc` doesn't start any more: `exec_access`, `inherited_fd`, `interrupted`, `job_of`, `kill_job`, `pipe`, `poll` and `wait_job`. The start fails with `ENOEXEC`, and a message names the call. In 0.0.213 such a program still ran. Build it again with the current C library. In your own code, use `posix_spawnp` and `waitpid` to run a child, or `execvp` to replace the current program.
