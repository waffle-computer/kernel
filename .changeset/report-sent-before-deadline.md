---
"@waffle-os/runtime": patch
---

A browser test page sends each report at least once, even when a slow machine uses up the report's delivery time before the first send. It used to fail with "Report acknowledgement lost" without having sent anything.
