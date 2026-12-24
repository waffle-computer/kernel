---
"@waffle-os/runtime": patch
---

Wake a signal handler that waits, for example in `raise`, while its thread was waiting for something else. It could hang for good.
