---
"@waffle-os/runtime": patch
---

A refused file or symlink replacement no longer expires an older operation. Retrying one of the last 256 committed replacements returns its original version and leaves newer contents in place, including after a restart.
