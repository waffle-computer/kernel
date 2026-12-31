---
"@waffle-os/runtime": patch
---

The page's own file calls no longer wait for a timer when they need the disk. So `readFile`, `listFiles` and the others are as fast in a hidden tab as in a visible one.

`writeFile` that finds no room leaves a program of the system and a file whose contents are still to come as they were. A watch tells names that are no UTF-8 as `listFiles` does.

When two threads call `exec` at once, the arguments of the slower one are freed at once. A file can be renamed also when there is no room for a new name.
