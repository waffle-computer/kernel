---
"@waffle-os/runtime": patch
---

In Node and Bun, a file that a program had open in a mounted folder of the computer is now closed also when the runtime ends one of its threads just as that thread is about to close it. Before, it could stay open until the whole process ended, and `unmount()` waited for its time limit.
