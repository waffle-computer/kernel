---
"@waffle-os/runtime": patch
---

Retry `fd_fdstat_get`, `fd_fdstat_set_flags`, and `fd_fdstat_set_rights` when another thread replaces the descriptor during the call. A closed descriptor returns `EBADF`.
