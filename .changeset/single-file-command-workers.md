---
"@waffle-os/runtime": patch
---

`waffle()` builds every Worker as one file except the display service, whose WebGPU replay stays a lazy chunk. Commands no longer load a split Worker in stages, and an app no longer has to choose between fast commands and a lazy GPU. The `singleFileWorkers` option is gone: delete it, and any `worker: { format: "es" }` you set with it.
