---
"@waffle-os/runtime": patch
---

Keep a threaded `exec` going when another thread exits. Once `exec` was accepted, a thread of the old program that called `proc_exit`, returned from `main` or trapped could still end the process with its own status, and the new program never ran. Now only that thread ends, as on Linux. A signal that terminates the process still wins.
