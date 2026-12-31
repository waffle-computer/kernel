---
"@waffle-os/runtime": patch
---

When a page filled a file that is still loading, it could take hold of that file while its directory was only just coming from the disk. If those names were then given back, for example because the tables were full, the kernel freed the file while the page had it open. Now the page waits until the names are there.
