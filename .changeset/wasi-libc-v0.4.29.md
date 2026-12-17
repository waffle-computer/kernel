---
"@waffle-os/runtime": patch
---

Pin `waffle-computer/wasi-libc` `waffle-v0.4.29`: `popen` and `pclose`, `getrlimit`, `setrlimit` and `prlimit`, `ppoll` and `pselect` that wait under their signal mask, the thread scheduling calls and `memalign`. A signal sent to a process whose main thread called `pthread_exit` now goes to a thread that is still running. The command runner answers the three calls the new libc adds. A program that defines its own static `pthread_getschedparam` or `pthread_setschedparam` must remove it, because the headers now declare both.
