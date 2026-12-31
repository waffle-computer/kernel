---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, `ppoll` and `pselect` without any time always fail with `EINTR` when a signal waits that only their mask lets in. Before, they could answer 0 and leave the signal waiting, if another Worker used the kernel's tables at that moment. `epoll_pwait` with a very short timeout could miss such a signal too. Pages still run the core in TypeScript.
