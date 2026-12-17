---
"@waffle-os/runtime": patch
---

Guest JavaScript that replaces `RangeError`, or adds `Symbol.hasInstance` to `Error`, can no longer make the runtime's process imports return an errno for a process exit, a `siglongjmp` or an internal failure. Those now propagate whatever the guest does to its globals.
