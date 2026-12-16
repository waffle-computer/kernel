---
"@waffle-os/runtime": patch
---

Admit shared guest memory up to 3.75 GiB. A declared maximum above 256 MiB is kept when the image's initial memory exceeds its default (32 MiB threaded, 256 MiB otherwise), still bounded by the page's reservation ledger; stock declarations keep their current defaults, and `verifyWasiGuest` enforces the same rule at build time. Preview 1 imports now read guest addresses, lengths and counts as unsigned, so argument and environment vectors, `random_get`, `fd_fdstat_get`, `fd_seek`, `fd_tell` and regular and synthetic file `fd_read`, `fd_write`, `fd_pread` and `fd_pwrite` work above 2 GiB, and an iovec array that does not fit in memory is `EFAULT`.
