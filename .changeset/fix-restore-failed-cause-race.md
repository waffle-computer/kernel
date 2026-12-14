---
"@waffle-os/runtime": patch
---

Keep continuation restore control clear until the page records pre-ready child restore failures so rollback preserves the child failure cause instead of racing with the owner's control-word poll.
