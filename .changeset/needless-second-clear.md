---
"@waffle-os/runtime": patch
---

Waffle now checks whether a failed OPFS root listing used the current storage bucket. A stale or unverified root gives an I/O error, so you can retry the open with fresh handles. Never clear site data automatically in response to `STORAGE_RESTART_REQUIRED`. Another tab may already have saved new files.
