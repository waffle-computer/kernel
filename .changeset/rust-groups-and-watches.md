---
"@waffle-os/runtime": patch
---

Rust programs can start commands in their own process group or session with `Command::process_group` and `Command::setsid`, run `pre_exec` closures before `exec()`, and watch directories through `libc`'s inotify calls. `libc::fork`, `forkpty` and `daemon` now also work on `wasm32-unknown-waffle-threads`.
