---
"@waffle-os/runtime": patch
---

Write the version strings in every `stat` reply straight into the reply buffer instead of encoding each one into a temporary array first.
