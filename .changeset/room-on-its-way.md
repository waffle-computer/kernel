---
"@waffle-os/runtime": patch
---

On a full device, a write right after a start waits for the room that the old files in `/tmp` give back. It could fail with "No space left" while that room was only a few flushes away.
