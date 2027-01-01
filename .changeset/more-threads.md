---
"@waffle-os/runtime": patch
---

A process can have 128 threads beside its first one, where it could have 32. A page has room for 312 processes and threads, where it had room for 120. Each page reserves 0.9 MB more shared memory for that at its start.

A program whose threads all begin to wait at the same time no longer fills the stack of its Worker. Firefox ended one with 128 of them.
