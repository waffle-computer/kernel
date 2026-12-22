---
"@waffle-os/runtime": patch
---

`wasiBuildConfiguration` takes `idleSleep: true` to link `waffle-idle-sleep.o`, which lets a shell give up its Worker and memory while it waits for terminal input. The program must call `fork`, and the build needs the continuation fork profile and an unthreaded target.
