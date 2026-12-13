---
"@waffle-os/runtime": patch
---

Replace the retired `runtime_proc.cwd` startup snapshot with an immutable per-image `runtime_fs.cwd_route() -> i32` contract, harden live root identity checks across sibling threads and paired hard links, link the shared process profile across profiled commands, and pin `wasi-libc` `waffle-v0.4.18`.
