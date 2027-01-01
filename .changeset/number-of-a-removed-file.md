---
"@waffle-os/runtime": patch
---

After a power cut that lost commits in the middle of the disk's log, a new file no longer gets the number of a missing one when all that is left of a file is its removal. Only Safari and Firefox on Apple's systems can lose commits that way. Saved files were never affected.
