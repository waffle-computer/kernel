---
"@waffle-os/runtime": patch
---

Keep the selected open file description alive throughout `fd_fdstat_get`, seek, and related descriptor operations so a concurrent close or renumber cannot mix data from two files. Socket reads and writes now report `EBADF` if another thread replaces the socket during the flag lookup.
