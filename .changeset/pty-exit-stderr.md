---
"@waffle-os/runtime": patch
---

Deliver an uncaught guest error once to the process's terminal or redirected stderr. If another thread replaces stderr during delivery, stop before writing to the new destination.
