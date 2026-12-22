---
"@waffle-os/runtime": patch
---

`wasiBuildConfiguration` takes `idleSleep: true` to link `waffle-idle-sleep.o`, which lets a program give up its Worker and memory while it waits for terminal input. It needs the continuation fork profile and an unthreaded target.
