---
"@waffle-os/runtime": patch
---

After a page comes back whose last save was cut off, a `sync` no longer takes minutes on a disk that needs long for each write. What that save had written goes to the disk once more, and it went there in single blocks of 4 KiB. Now it goes in pieces of up to 1 MiB, as in the first save. The same holds after a browser has restarted its storage in the middle of a save. On an ordinary disk both take a fraction of a second.
