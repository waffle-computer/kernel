---
"@waffle-os/runtime": patch
---

A program's memory ends for the kernel where the program says that it ends. Its memory could have more pages than that, because a larger program had it before or because it was made larger ahead, and then a call took an address behind the end instead of answering `EFAULT`.
