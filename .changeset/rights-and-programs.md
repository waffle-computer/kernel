---
"@waffle-os/runtime": patch
---

`access` and `faccessat` ask for the right to read and to write as well, and not only for the right to run a file. So `test -w /etc/services` says no. Root may do everything but start a file that nobody may start.

`/proc` shows programs only, and not what the page itself has in the kernel. The last process number in `/proc/loadavg` and the count in `/proc/stat` no longer go down when a process ends.
