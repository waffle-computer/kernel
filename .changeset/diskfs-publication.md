---
"@waffle-os/runtime": patch
---

Diskfs lets writes that fit in memory proceed while it saves a published file, symlink or tree. Watchers see the change as soon as readers can see it. The durable call still waits for storage to confirm the commit.
