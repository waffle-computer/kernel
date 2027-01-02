---
"@waffle-os/runtime": patch
---

Waffle dates file changes a few milliseconds behind the computer's clock. This keeps browser clock rounding from making `make` warn that a new file is in the future or `find -mtime 0` miss a file just after `touch`.
