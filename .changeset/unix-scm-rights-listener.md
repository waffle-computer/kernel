---
"@waffle-os/runtime": patch
---

Add `AF_UNIX` `SCM_RIGHTS` descriptor passing (`runtime_net.sendmsg`/`recvmsg`), connect-time `SO_PEERCRED`, and a directory-scoped local listener on `RuntimeNetwork`.
