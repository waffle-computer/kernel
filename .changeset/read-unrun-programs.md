---
"@waffle-os/runtime": patch
---

On the new kernel, `filesystem.readFile()` answered with an empty file for an installed program that nobody had run yet, and a file opened under a program's second name said that its content was pending. Both now load the program first. `stat()` gives such a program the size from its receipt. Without a receipt it reports `pending: true` until the program is loaded, because nobody knows the size before that.
