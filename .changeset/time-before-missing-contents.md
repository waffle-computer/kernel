---
"@waffle-os/runtime": patch
---

When the last save before a power cut has lost contents, `SavesLost` tells the time of the last change before that save. Until now it told a time from that save itself, although some of its changes were missing.
