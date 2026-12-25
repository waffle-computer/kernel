---
"@waffle-os/runtime": patch
---

In a program with threads, `rename`, `access`, `mkdir` and other calls with a relative path take the kernel's lock two times less often. A `rename` is about half a microsecond faster.
