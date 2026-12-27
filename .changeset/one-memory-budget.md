---
"@waffle-os/runtime": patch
---

Count `filesystemBudget.tmpfsBytes` for all mounts in memory together beside a saved root too when it is below 8 MiB. Without a budget the limit there is 512 MiB, not 520. The time zones in `/usr/share/zoneinfo` don't count, so programs can read them with any budget.
