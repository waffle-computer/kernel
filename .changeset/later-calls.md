---
"@waffle-os/runtime": patch
---

A page loads about 8.6 KB less before its first prompt, in fewer files. The code behind its file calls, and what installs programs, comes when a program has first printed something, or with the first call that needs it.
