---
"@waffle-os/runtime": patch
---

When a thread unblocks several pending fatal signals at once, Waffle now reports the same terminating signal as Linux. For example, SIGSEGV takes priority over SIGHUP.
