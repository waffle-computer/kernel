---
"@waffle-os/runtime": patch
---

A refused `filesystem.writeFile`, such as an exclusive write to a file that exists or a conditional write whose content does not match, no longer makes the next change check every folder the page watches or holds open.
