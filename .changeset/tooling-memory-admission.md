---
"@waffle-os/runtime": patch
---

`@waffle-os/runtime/tooling` now exports `admittedMaximumPages`, `THREAD_DEFAULT_MEMORY_PAGES` and `SHARED_MEMORY_MAX_PAGES`, the rule the runtime uses to choose a guest's shared memory maximum. Build tools can use it to size their programs instead of copying it.
