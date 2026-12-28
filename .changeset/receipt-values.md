---
"@waffle-os/runtime": patch
---

Waffle now keeps the function indices and copy addresses it validated in a prepared program receipt. If reading a workspace ownership signal throws during startup, Waffle releases the page listeners and shared memory ledger.
