---
"@waffle-os/runtime": patch
---

A thread of a threaded program can now send a signal to one other thread of its process with the new `runtime_proc.thread_kill(local, sig)` import (Linux `tgkill`). Each secondary thread keeps its own pending signals beside its own mask: a caught signal runs its handler on that thread and interrupts the thread's blocking waits (`read`, `poll`, sleeps, `epoll_pwait`, `waitpid`, condition-variable waits, `pause` and `sigsuspend`) with Linux's restart rules, a blocked signal waits for that thread to unblock it, `SIG_IGN` discards it, and a default action ends or stops the whole process. `sigpending`, `claim_signal`, `sigsuspend` and `pause` now work on secondary threads.
