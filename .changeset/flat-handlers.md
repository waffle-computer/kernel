---
"@waffle-os/runtime": patch
---

Signal handlers of a program run one after another, not each inside the one before. A program that got many signals used one more stack for each, until the browser had no more.
