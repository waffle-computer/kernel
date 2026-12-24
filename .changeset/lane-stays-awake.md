---
"@waffle-os/runtime": patch
---

A program that runs JavaScript in its Worker's realm can start one that nobody has compiled yet. The start used to hang, because the Worker that compiles it fell asleep. Such a program now also hears its alarms and its timers, and a stop holds it until it goes on.
