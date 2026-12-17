---
"@waffle-os/runtime": patch
---

Creating or opening OPFS workspaces at the same time no longer fails with `EMFILE` ("Aggregate OPFS handle limit exceeded") while the I/O Worker of another volume is stopping. The request waits for the handles that Worker still holds, for at most the 20-second handoff budget.
