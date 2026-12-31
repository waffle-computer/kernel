---
"@waffle-os/runtime": patch
---

A program could ask for a file whose contents are still loading just as another program deleted or replaced it. Then the whole runtime could stop with "Broken kernel table: unreadable inode". Now the program looks again and finds the new file, or none.
