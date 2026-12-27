---
"@waffle-os/runtime": patch
---

When the disk fails while a page saves, and that page is closed, the next page with the workspace now tells `onError` with a `ChangesLostError` that the last changes are missing. Before, nobody heard of it. When the disk has the changes after all, nothing is told.
