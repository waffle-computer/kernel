---
"@waffle-os/runtime": patch
---

After a power cut, a tab now makes sure before its first save that what it has read can't go missing in the next one. An `fsync` that went well no longer returns the error of a later save.
