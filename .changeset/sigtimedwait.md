---
"@waffle-os/runtime": patch
---

Add POSIX `runtime_proc.sigtimedwait` host ABI import, masked pending-signal claim (`takeMaskedPendingSignalWithInfo`), blocked-signal park wakeups, and blocked POSIX timer signal claiming for `sigtimedwait`/`sigwaitinfo`/`sigwait`, and bump the pinned Waffle `wasi-libc` sysroot to `waffle-v0.4.25`.
