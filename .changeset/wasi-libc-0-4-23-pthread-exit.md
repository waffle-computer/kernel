---
"@waffle-os/runtime": patch
"@waffle-os/relay": patch
---

Use Waffle libc 0.4.23 for explicit pthread exit and cleanup. Report up to four online CPUs through sysconf and procfs so automatic pools fit the per-process thread limit. Program tooling can now build, verify and stage continuation fork programs, including pthread commands.
