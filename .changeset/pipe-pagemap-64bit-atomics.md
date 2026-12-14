---
"@waffle-os/runtime": patch
---

Fix a race during pipe page reuse by reading the physical page ID and its lap together in one atomic load.
