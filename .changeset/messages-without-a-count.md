---
"@waffle-os/runtime": patch
---

A program with an adapter can leave out the pointers for what `recv`, `recvfrom` and `recvmsg` have received, as the host ABI allows. Before, that filled the rest of its buffer, or of its list of descriptors, with bytes of earlier calls. With `MSG_WAITALL` and more than 64 KiB, such a call could also write over descriptors that had come, or stop too early.

It can also leave out the pointer for the length of `send`, `sendto` and `sendmsg`. Before, such a call with more than 64 KiB could stop after the first 64 KiB, answer success and write the length to address 0 of the program.

A signal handler of such a program can make calls of its own while another call waits. Before, what the last of them had written was written a second time when the waiting call ended, with other bytes.
