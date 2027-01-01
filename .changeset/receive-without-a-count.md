---
"@waffle-os/runtime": patch
---

A program with an adapter can leave out the pointers for what `recv`, `recvfrom` and `recvmsg` have received, as the host ABI allows. Before, that filled the rest of its buffer, or of its list of descriptors, with bytes of earlier calls. With `MSG_WAITALL` and more than 64 KiB, such a call could also write over descriptors that had come, or stop too early.
