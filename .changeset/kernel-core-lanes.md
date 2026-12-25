---
"@waffle-os/runtime": patch
---

The kernel's core in Rust now also makes the calls of programs that run in a Worker of their own. Pages still run the core in TypeScript, so programs notice no difference yet.
