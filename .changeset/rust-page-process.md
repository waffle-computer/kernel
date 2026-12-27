---
"@waffle-os/runtime": patch
---

The Rust core now handles the page's process from creation through shutdown. A busy lock makes the page retry. If the core cannot start a program or handle a pipe, the error names the operation.
