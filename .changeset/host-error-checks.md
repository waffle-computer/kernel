---
"@waffle-os/runtime": patch
---

Guest JavaScript that replaces `RangeError`, adds `Symbol.hasInstance` to `Error`, or puts `RangeError.prototype` behind `Error.prototype` or `WebAssembly.Exception.prototype` can no longer make the runtime's process imports return `ENOMEM` for a process exit, a `siglongjmp` or an internal failure. Those throws now propagate. A failed allocation in Firefox, which throws a string and not a `RangeError`, now returns `ENOMEM` as it does in other browsers.
