---
"@waffle-os/runtime": patch
---

Report end of file to a nonblocking pipe read while the relay finishes its last delivery. A reader that had taken every byte of a fully closed pipe could get `EAGAIN` instead.
