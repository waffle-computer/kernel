---
"@waffle-os/runtime": patch
---

The kernel now tracks when a command needs input from a stream factory. The first read or poll can open the stream, and commands that ignore stdin leave it unopened.
