---
"@waffle-os/runtime": patch
---

Track background sync scheduling per Diskfs driver in the kernel Worker and trigger background saves or predecessor waits from accepted buffered writes once unfrozen resident blocks cross 4 MiB or 8 MiB.
