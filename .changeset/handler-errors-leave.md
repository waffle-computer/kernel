---
"@waffle-os/runtime": patch
---

An error that leaves a signal handler now always leaves the system call that ran the handler. A stack overflow in a handler used to come back from the call as `ENOMEM` or `EIO`, and the program carried on. Now it ends the program with a diagnostic, as an overflow outside a handler does. Guest JavaScript can no longer change how the runtime classifies an exit, a `siglongjmp` or a failed fork by hooking `instanceof`. In Firefox, `spawn`, `exec`, `fork` and thread starts now report `ENOMEM` when an allocation fails.
