---
"@waffle-os/runtime": patch
---

When the page reads, lists or writes files that are only on the disk, or finds the lock of the files taken, it goes on as soon as the disk has answered or the lock is free. Until now it waited for the next run of a timer, and a browser runs the timers of a hidden tab only once a second or less. So the first look at a large folder is much faster, and doesn't take seconds in a hidden tab.

`writeFile` that finds no room in memory leaves a program of the system and a file whose contents are still to come as they were. A watch tells names that are no UTF-8 as `listFiles` does.

When two threads call `exec` at once, the arguments of the slower one are freed at once. While new names find no room, a file can still get another one that needs no more room than its old one, unless a folder that came back from the disk has taken the last of it.
