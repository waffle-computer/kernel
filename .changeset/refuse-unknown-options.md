---
"@waffle-os/runtime": patch
---

`createRuntime()` throws a `TypeError` for an option that it doesn't have, and names it. That includes `onProcessAdmission`, `observeOperations`, `hostIdentity`, `processHost` and the Worker factories of 0.0.212, which are gone. `registerAdapter()` refuses a function, because it takes the address of a module.
