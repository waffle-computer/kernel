---
"@waffle-os/runtime": patch
---

Repeating a `replaceFile` on disk storage with the same `operation` returns the first answer even when that change is not saved yet. It failed with `EINVAL` until the volume was saved. Asking again with `durability: "durable"` resolves once the first change is saved.

Reusing an `operation` with other arguments, content or a different destination is still refused. That now includes a sealed file stage in place of an unsealed one, or the reverse. A volume saved by an older version does not record whether the file was sealed, so repeating a sealed `replaceFile` from before the update fails with `EINVAL` and changes nothing. An `ifSize` above 2^64 - 1 fails with `EINVAL`.
