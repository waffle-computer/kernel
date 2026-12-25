---
"@waffle-os/runtime": patch
---

A site opens again when a power cut during its first saves has also taken the length of its file. Before, every start failed with `UNSUPPORTED_FORMAT`, although nothing was lost, and `workspaces.eraseCorrupt` refused to erase the volume.
