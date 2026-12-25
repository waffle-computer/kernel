---
"@waffle-os/runtime": patch
---

A page loads about 7 KB less before its first prompt. The code behind its file calls, and what installs programs, comes when a program has first printed something, or with the first call that needs it.
