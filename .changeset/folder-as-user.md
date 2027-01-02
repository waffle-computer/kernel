---
"@waffle-os/runtime": patch
---

Open a folder with `runtime.filesystem.root(path, { asUser: true })` to work with the same permissions as programs. Programs can keep editing their files after a page replaces them.
