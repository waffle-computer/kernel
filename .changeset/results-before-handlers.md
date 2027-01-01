---
"@waffle-os/runtime": patch
---

A signal handler that runs before a system call returns finds the results of that call in memory, also in programs that run without the kernel's tables. They stay there when the handler jumps out. In a message or a listing of more than 64 KiB, the handler finds the count of everything moved so far and can no longer change what is sent next.
