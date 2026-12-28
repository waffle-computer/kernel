---
"@waffle-os/runtime": patch
---

Waffle now detects when you clear site data during the first storage check. `dispose()` keeps retrying a refused save while that check is pending. `eraseCorrupt` reports a lock failure to its caller and stops waiting if its disk Worker goes silent.
