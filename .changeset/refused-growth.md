---
"@waffle-os/runtime": patch
---

Repeated writes to a full 2 GiB volume no longer scan the whole volume on every refusal. Waffle keeps up to 1 MiB available for deletes and small updates, and checks for space again when files shrink or snapshots release their blocks.
