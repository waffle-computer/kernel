---
"@waffle-os/runtime": patch
---

`registerProgram(path, { preload: true, source })` loads and compiles a program before anybody runs it, so its first run doesn't wait for that. Nothing else waits for it either, and if it fails, the first run tries again. `runtime.programs.preload()` compiles the program too, where it only loaded the bytes before.
