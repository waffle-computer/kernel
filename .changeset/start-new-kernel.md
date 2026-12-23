---
"@waffle-os/runtime": patch
---

`createRuntime()` starts the new kernel, and the old process and file code is gone. Programs, pipes, `fork`, signals, `runtime.run()`, commands with streams, and reading, writing and watching files work. Everything else in the interface throws `NotBuiltYet` with the name of the call for now: terminals, mounts and persistent workspaces, the network, display, audio, media, `boot()`, registering programs, and a runtime in Node or Bun.

These are gone for good: host commands, cooperative modules, `runtime.processes()`, `workspaces` except `eraseCorrupt()`, `connectRuntimeView()` and view grants, and the package entries for Node, storage tests and the old kernel's Workers.
