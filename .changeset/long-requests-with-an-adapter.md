---
"@waffle-os/runtime": patch
---

A program with a JavaScript adapter can start another one with argument lists of up to 2 MiB, like any other program. Before, about 128 KiB were too much.
