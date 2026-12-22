---
"@waffle-os/runtime": patch
---

After the site's data is cleared in Chromium, a tab from before the clear no longer starts the workspace beside a new tab. Such a tab could still be waiting for the storage when the clear replaced the site's locks. Once the old leading tab closed, it took the old lock and opened the new files. Both tabs said that they led, and the new one could fail with `STORAGE_HANDOFF_TIMEOUT` after 20 seconds. The waiting tab now ends with `OWNER_LOST` and asks for a reload, also if the clear comes just before it opens its files. The same holds for a runtime without presence, whether it opens a disk at its start or mounts one later.
