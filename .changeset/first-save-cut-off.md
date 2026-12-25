---
"@waffle-os/runtime": patch
---

A site opens again when a power cut during its first saves has also taken the length of its file. It starts empty then, because those saves are gone. Before, every start failed with `UNSUPPORTED_FORMAT`, and `workspaces.eraseCorrupt` refused to erase the volume.
