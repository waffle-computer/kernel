---
"@waffle-os/runtime": patch
---

Fix `SCM_RIGHTS` transfer quota leaks on `releaseTransferFds` faults and prevent `LocalService.send` from wedging `client.send` or emitting duplicate replies on throws and concurrent closes.
