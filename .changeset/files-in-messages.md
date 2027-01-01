---
"@waffle-os/runtime": patch
---

Programs can send open files to each other over Unix stream sockets with `sendmsg` and `recvmsg`. `SO_PEERCRED` also tells the user and the group of the other side, and a client is told who called `listen`.
