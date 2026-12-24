---
"@waffle-os/runtime": patch
---

When a program's stack runs full in the middle of a system call, the other programs go on at once. Before, they could wait until the Worker of that program made its next change, which may be never.
