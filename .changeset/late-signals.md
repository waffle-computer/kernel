---
"@waffle-os/runtime": patch
---

Handle a signal that has already come before a program holds signals back, begins to wait with another mask, or ends a thread. Such a signal could stay unanswered for good.
