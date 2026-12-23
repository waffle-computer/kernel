---
"@waffle-os/runtime": patch
---

Write far less to OPFS while a program stored there is running. A pinned file, such as a running program's own executable, no longer stops the filesystem from changing its other unsaved tree pages in place. Deleting, copying and reading back 200 small files writes about 4 MB instead of 33 MB.
