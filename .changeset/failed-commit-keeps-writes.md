---
"@waffle-os/runtime": patch
---

Writes are no longer lost when storage is full. When the background commit failed because the site had used up its quota, the kernel dropped every write since the last commit and returned to the older content without telling anyone. A hidden page could then report itself parked, and `close()` and `dispose()` could succeed, with the old data on disk. The kernel now keeps those writes, tries the commit again until it succeeds, and fails every `sync()` with `ENOSPC` until then. Meanwhile a call that adds data fails with `ENOSPC`, and deleting, shortening and renaming still work. A hidden page keeps its storage until the writes are saved.

`dispose()` now names every workspace it could not save, and an error with several causes carries an error code.
