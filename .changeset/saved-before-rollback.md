---
"@waffle-os/runtime": patch
---

After a power cut, a second interruption during recovery could silently undo a saved change. Waffle now preserves the log entry that proves the save until both root records confirm it. It also checks an unreadable root record again before clearing the log.
