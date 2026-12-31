---
"@waffle-os/runtime": patch
---

When the page has 1,024 files open already, a program that waits for a late file gets `EMFILE`.
