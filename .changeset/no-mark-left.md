---
"@waffle-os/runtime": patch
---

A system call that is cut off leaves no mark behind in its Worker, so the next change there begins as if that call had never been. If the call had already made a new file, that is also saved when nothing else is written afterwards.
