---
"@waffle-os/runtime": patch
---

The tooling command runner runs threaded guests on Waffle's kernel under Bun as well as Node 26, and its tests run every kernel-path case, including the CMake emulator project, under both. Its stock Preview 1 host refuses Bun with `StockHostUnavailableError` (status 126 from the CLI) instead of losing the guest's exit status and post-exit checks such as `--require-clock-read`.
