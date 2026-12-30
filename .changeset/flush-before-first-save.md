---
"@waffle-os/runtime": patch
---

The first save of a tab is faster. The flushes that it has to wait for are now made while the tab is idle, so a tab that is closed soon after its first change is more likely to have saved it. A tab that opens in the background makes no such flushes until somebody looks at it.
