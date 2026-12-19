---
"@waffle-os/runtime": patch
---

The page runner no longer fails the first page with "navigation timed out" when the disk is busy. Chromium answers its first request only after it has read the new profile's cookie database, and that time counted against the page. The runner now waits for it while the browser starts.
