---
"@waffle-os/runtime": patch
---

A program's own JavaScript gets only the browser functions that are on a list, and no longer the browser's network. Everything else in its Worker is closed, also what later browsers add. Such a program can report only an end that a process can have.
