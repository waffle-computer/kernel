---
"@waffle-os/runtime": patch
---

On a full disk, deleting or shortening a file now makes room within a moment. Before, everything that waited to be saved could wait for up to 30 seconds more. A disk that refuses everything for hours no longer makes the storage Worker use more and more memory.
