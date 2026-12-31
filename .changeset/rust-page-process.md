---
"@waffle-os/runtime": patch
---

The kernel now handles the page's process from creation through shutdown. A busy lock makes the page retry. If it cannot start a program or handle a pipe, the error names the operation.
