---
"@waffle-os/runtime": patch
---

`sigtimedwait` and `sigwaitinfo` say correctly whether a signal came from a thread of the program or was sent to the whole process. They repeated what was true of the last signal that a handler got.
