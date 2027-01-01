---
"@waffle-os/runtime": patch
---

A process can have 128 threads beside its first one, where it could have 32. A page has room for 312 processes and threads, where it had room for 120. Each page reserves 0.9 MB more shared memory for that at its start.

When more than about 120 programs or threads begin to wait at the same moment, they no longer fill the stack of their Worker. Firefox could end one of them for that.
