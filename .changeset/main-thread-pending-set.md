---
"@waffle-os/runtime": patch
---

Give the main thread its own pending signals, as Linux does: `pthread_kill` to it and a `sigqueue` of the same signal are two deliveries, its own first. `timer_settime` and `timer_delete` discard the signal of an earlier expiry, and a timer's signal that is blocked stays pending even when it is ignored.
