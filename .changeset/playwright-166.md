---
"@waffle-os/runtime": patch
---

The optional Playwright driver now requires Playwright 1.66.1 or later in the 1.x series. Its Chromium build includes a fix for a crash when a Worker ends during a timed `Atomics.waitAsync`.
