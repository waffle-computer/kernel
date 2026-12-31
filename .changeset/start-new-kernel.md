---
"@waffle-os/runtime": patch
---

`createRuntime()` starts a new kernel, written in Rust, and the old process and file code is gone. Programs, pipes, `fork`, signals, `runtime.run()`, commands with streams, workspaces in memory or OPFS, and reading, writing and watching files work. Most calls that the new kernel doesn't have yet throw `NotBuiltYet` with their name. `runtime.audio()` and `runtime.media()` are among them, so an app that plays or records sound, or uses the browser's coders, has to stay on 0.0.212. `docs/status.md` lists more of them.

Programs that were prepared for 0.0.212 or earlier don't start on it, among them all of `programs-v0.0.43`, so an app that installs released programs has to stay on 0.0.212 until there is a newer programs release.

With `waffle()`, Vite builds the runtime's Workers and Wasm files into your app. Publish the whole build. `docs/guides/bundlers.md` says what other bundlers need.

These are gone for good: host commands, cooperative modules, `runtime.processes()`, `workspaces` except `eraseCorrupt()`, `connectRuntimeView()`, and the package entries for Node, storage tests and the old kernel's Workers. For terminal sharing across tabs, use `joinWorkspace()` with `lease.serve()`. The old filesystem view has no direct replacement.
