---
"@waffle-os/runtime": patch
---

At most 64 closed connections to one previewed server still send what the server has not read. One more resets the oldest, which loses what the server has not read, so that sockets stay free for other programs.
