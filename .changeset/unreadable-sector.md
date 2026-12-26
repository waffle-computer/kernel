---
"@waffle-os/runtime": patch
---

Open a volume also when the device can't read one block of it, wherever the rest says enough: one of the two records it begins with, unused parts of its log, or contents of the last commit. When that block could have told of missing changes, the page hears once that some may be missing. Before, no file could be opened any more. When a volume still can't be opened because of the device, the start fails with `EIO`, and never with `CORRUPT_DISK`, so nothing offers to erase it.
