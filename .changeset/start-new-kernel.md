---
"@waffle-os/runtime": patch
---

`createRuntime()` starts the new kernel, and the old process and file code is gone. Programs, pipes, `fork`, signals, `runtime.run()`, commands with streams, workspaces in memory or OPFS, and reading, writing and watching files work. Everything else in the interface throws `NotBuiltYet` with the name of the call for now: terminals, mounts, sharing a workspace between tabs, the network, display, audio, media, `boot()`, registering programs, and a runtime in Bun. The package entry doesn't load in Node for now.

The kernel has its own Workers. An app that Vite builds with `waffle()` has nothing to serve for them. `docs/guides/bundlers.md` says what other bundlers need.

These are gone for good: host commands, cooperative modules, `runtime.processes()`, `workspaces` except `eraseCorrupt()`, `connectRuntimeView()` and view grants, and the package entries for Node, storage tests and the old kernel's Workers.
