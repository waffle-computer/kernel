---
"@waffle-os/runtime": patch
---

When a site's data is cleared while a tab is starting, a workspace saved by a new tab stays the one that later tabs open. In Chromium 161 the old tab could make a second, empty file for the same workspace after the clear, and the next tab could open that one, so the saved files seemed to be gone and nobody was told. A start now looks once more whether the site was cleared before it uses an empty file, and a start that finds several files opens the one with data.
