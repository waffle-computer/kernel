---
"@waffle-os/runtime": patch
---

Guests can call `sigqueue(pid, sig, value)` through the new `runtime_proc.sigqueue` import. It is refused exactly where `kill` is refused, and the receiver reads `SI_QUEUE` with the kernel-filled sender pid and uid and the caller's value through `sigtimedwait`, `signalfd` and `claim_signal`.
