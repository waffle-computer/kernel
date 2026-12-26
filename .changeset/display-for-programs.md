---
"@waffle-os/runtime": patch
---

`runtime.display()` works again: surfaces show pixels, and a command with the option `graphics` can use the graphics card, as can everything it starts. Threaded programs can use it too, and `runtime_gpu.open` opens the next connection after a close.

When a connection ends, the picture that its program has painted goes and the shared memory of the connection is freed. `dispose()` no longer waits for ever for a display Worker that doesn't answer: after `filesystem.shutdownTimeoutMs` it ends that Worker, saves the files and rejects.

`display.grant()` and the type `DisplayGraphicsGrant` are gone. Pass a graphics session to a command instead.
