---
"@waffle-os/runtime": patch
---

In Safari and Bun, a memory group member now stops waiting if its wait closes while the Worker is collecting garbage between futex wait steps.
