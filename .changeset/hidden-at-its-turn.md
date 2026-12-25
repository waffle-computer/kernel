---
"@waffle-os/runtime": patch
---

A tab that is hidden just as its disk Worker gets the workspace's lock gives it back. It sometimes kept the lock for as long as it was hidden, and no other tab could open the workspace.
