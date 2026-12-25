---
"@waffle-os/runtime": patch
---

`createRuntime()` works in Node 26 and in Bun, without a page and without any option. It starts its Workers as threads, and `dispose()` waits until all of them have ended. `nodeWorkers()` and `waitStatus` are gone: a command's `exit` has its `status`.
