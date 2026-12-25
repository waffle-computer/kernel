---
"@waffle-os/runtime": patch
---

`boot()` works on the new kernel. The program starts as process number 1, with the console as its input and output. Programs find the console as `/dev/console` too. When the system is over, each of its terminals still has all that was printed, also for a page that reads it only then.

An executable that doesn't exist no longer makes `boot()` reject. The system is over at once instead, and `result` says that process number 1 failed to start.
