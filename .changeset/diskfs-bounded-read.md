---
"@waffle-os/runtime": patch
---

On persistent workspaces, programs can now finish small reads while Diskfs writes an unrelated file, as long as the write leaves the blocks safe to read.
