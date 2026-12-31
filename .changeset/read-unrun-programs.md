---
"@waffle-os/runtime": patch
---

`filesystem.readFile()` of an installed program that nobody has run yet loads the program first, and so does opening it under its second name. `stat()` gives such a program the size from its receipt. Without a receipt it reports `pending: true` until the program is loaded, because nobody knows the size before that.
