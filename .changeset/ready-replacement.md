---
"@waffle-os/runtime": patch
---

A file that arrives while a replacement Worker starts now waits until the Worker can receive it. Failed starts and failed sends no longer leave extra work for shutdown or keep an idle Worker alive.
