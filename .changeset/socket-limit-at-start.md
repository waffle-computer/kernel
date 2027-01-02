---
"@waffle-os/runtime": patch
---

A stream send or `MSG_WAITALL` receive now keeps its original timeout if another thread changes it after the first byte moves. Programs with a JavaScript adapter still split calls larger than 64 KiB into pieces and read the timeout again for each piece.
