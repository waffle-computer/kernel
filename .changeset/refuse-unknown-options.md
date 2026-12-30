---
"@waffle-os/runtime": patch
---

`createRuntime()` throws a `TypeError` for an option that it doesn't have, and names it. Until now a page ignored `onProcessAdmission`, `observeOperations`, `hostIdentity`, `processHost` and the old Worker factories without a word. `registerAdapter()` refuses a function, because it takes the address of a module.
