---
"@waffle-os/runtime": patch
---

Mount read-only `/usr/share/zoneinfo` (`ZoneinfoDriver`), add the unified filesystem-owned virtual `/etc/localtime` fallback symlink across VFS call paths, and add `RuntimeOptions.timezone` for per-runtime timezone configuration.
