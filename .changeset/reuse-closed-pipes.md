---
"@waffle-os/runtime": patch
---

Let a long-running program keep opening pipes under a memory budget. Each pipe a program made counted against its 64 MiB quota for as long as it ran, so a shell stopped with "Out of memory" after 251 command substitutions or pipelines. A program now uses the buffer of a closed pipe for its next one. The pipe layout version is 8.
