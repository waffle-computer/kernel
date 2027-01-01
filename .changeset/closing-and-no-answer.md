---
"@waffle-os/runtime": patch
---

When a slow browser doesn't say in time whether the workspace's file is still there, and the file finishes closing meanwhile, the runtime ends without an error. Until now it reported a possible loss, although everything was saved.
