---
"@waffle-os/runtime": patch
---

When recovery leaves out a save that an earlier mount could see, new files and folders no longer reuse file numbers from that save.
