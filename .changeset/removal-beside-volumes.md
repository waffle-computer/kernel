---
"@waffle-os/runtime": patch
---

Emptying a directory, with `filesystem.remove()` or a recursive `unlink` of a folder, never takes files out of a volume that is mounted in it or comes there meanwhile. Until now that could happen, with the kernel's core in TypeScript too: a volume was mounted on a directory in the tree while it was being removed, or a program renamed a directory above the tree. The caller heard `EBUSY`, and files of the volume were gone.

Both calls answer `true` only when they have removed the directory themselves. When a program had moved it away for a moment, they said `true` although it was still there. They answer `false` when nothing has the name in the end.

`filesystem.remove()` stays with the directory that it has found first. When another one got its name meanwhile, as with `mv out out.old; mv out.new out`, one call emptied both. Now it fails with `ESTALE`, or with `EXDEV` when the other one is on another volume, and the other one stays.

A recursive `unlink` of a folder ends with `ENOTEMPTY` when a program keeps adding names, where it went on for as long as they came. With the core in Rust, a folder that somebody has removed answers `EINVAL` when it is to remove itself.
