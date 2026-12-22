---
"@waffle-os/runtime": patch
---

Repeating a `replaceFile` on disk storage with the same `operation` returns the first answer even when that change is not saved yet. It failed with `EINVAL` until the volume was saved. Asking again with `durability: "durable"` resolves once the first change is saved. Reusing an `operation` with other arguments, content or a different destination is still refused. That now includes a sealed file stage in place of an unsealed one, or the reverse. An `ifSize` above 2^64 - 1 fails with `EINVAL`.
