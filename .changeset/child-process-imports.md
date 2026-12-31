---
"@waffle-os/runtime": patch
---

Rebuild programs that use the old job, pipe, poll, signal or executable lookup imports with the current C library. Waffle now rejects those imports before the program starts. Use `posix_spawnp` and `waitpid` to run a child, or `execvp` to replace the current program.
