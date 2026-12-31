---
"@waffle-os/runtime": patch
---

Mounting through a process's working directory now reports `ENOENT` if the directory was removed and `EBUSY` if another mount hides it. The kernel also rejects invalid job requests and file handles before they can change a process or read an unrelated file.
