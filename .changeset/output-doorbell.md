---
"@waffle-os/runtime": patch
---

Programs with long output no longer stop forever in a write. Captured output goes to the page through a shared buffer. When a program filled that buffer with one write of 64 KiB or more, the page could miss the signal that it had data to read, and then neither side woke the other. The same could happen when several threads or processes of one command wrote output at the same moment.
