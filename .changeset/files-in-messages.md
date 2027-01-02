---
"@waffle-os/runtime": patch
---

Programs can send open files to each other over Unix stream sockets with `sendmsg` and `recvmsg`. `SO_PEERCRED` tells the user and the group that the other process had, and no longer always the default ones, and a client is told who called `listen`.
