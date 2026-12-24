---
"@waffle-os/runtime": patch
---

A parent hears that its child has stopped only when none of the child's threads runs any more. Until now `waitpid` could report the stop while the child still wrote a line, from a thread in another Worker or because it had just been woken. A program that is stopped before it begins no longer makes its first call either.
