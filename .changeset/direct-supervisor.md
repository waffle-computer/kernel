---
"@waffle-os/runtime": patch
---

Keep guest-only process and filesystem code out of the page, so it loads about 44 KB less compressed JavaScript at startup and 76 KB less by the time its first program starts.
