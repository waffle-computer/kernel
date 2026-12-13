---
"@waffle-os/runtime": patch
---

During `exec`, `/proc/<pid>/cmdline` and `/proc/<pid>/status` now show the new program as soon as the old one retires. Readers could briefly see an empty command line and the old name.
