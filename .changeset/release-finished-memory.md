---
"@waffle-os/runtime": patch
---

The page no longer keeps a reference to a finished threaded program's shared memory. Before, the browser could not collect the last finished program's memory, so it stayed charged to the page's budget.
