---
"@waffle-os/runtime": patch
---

Operation diagnostics keep a row for every live image. When all rows are in use, the table adds another 16-row shared buffer, charged to the page's memory ledger. Before, the table had a fixed 16 rows. A process with a thread per CPU (16 threads plus its main thread) could find it full and count an image in `skippedImages`. Now `skippedImages` counts an image only when the ledger refuses another buffer.
