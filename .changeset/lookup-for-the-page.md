---
"@waffle-os/runtime": patch
---

`network().lookup()` works on the new kernel. It finds the addresses of a name as `getaddrinfo` does in a program: `/etc/hosts` first, then whoever `egress.resolve` asks, in the same order and with the same errors.
