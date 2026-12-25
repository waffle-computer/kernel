---
"@waffle-os/runtime": patch
---

`workspaces.eraseCorrupt(name)` works on the new kernel. It deletes a volume only when a start would fail on it with `CORRUPT_DISK`, and never because a read failed. If your app has its disk Worker elsewhere, pass the option `workers` here too.

A start on a volume whose folders for programs are damaged now fails with `CORRUPT_DISK`. Before, it failed with an error that had only a number, and nothing could erase that volume.

`/dev/ptmx` and the names in `/dev/pts` are in every system, and `/dev/tty` belongs to the group `tty`. A new volume no longer gets an empty `/bin` and `/usr/bin`, so an app can put links there to a system of its own.
