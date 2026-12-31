---
"@waffle-os/runtime": patch
---

If a page can't start the kernel, the start fails with an error that says why. When the kernel's file is missing or from another version, the error is a `RuntimeFileError` with the file's address.
