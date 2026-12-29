---
"@waffle-os/runtime": patch
---

With the Rust core, mounting through a process's working directory now reports `ENOENT` if the directory was removed and `EBUSY` if another mount hides it. The core also rejects invalid job requests and file handles before they can change a process or read an unrelated file.
