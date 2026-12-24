---
"@waffle-os/runtime": patch
---

A program whose download failed can be started again. Before, a Worker kept the failed download, and every later start of that program there failed too.

The kernel can also start a command in one step, end all processes that came of it, and say why its program could not begin. The page doesn't use this yet.
