---
"@waffle-os/runtime": patch
---

Open a volume also when the device can't read one block of it, wherever the rest says enough: one of the two records it begins with, its map of used blocks, unused parts of its log, or contents of the last commit. Before, no file could be opened any more. When a volume still can't be opened because of the device, the start fails with `EIO`, and never with `CORRUPT_DISK`, so nothing offers to erase it. A browser that refuses to make a volume's file shorter no longer ends the volume.
