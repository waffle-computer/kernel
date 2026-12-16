---
"@waffle-os/runtime": patch
---

Prepare, store and load programs up to 256 MiB. Wafflify reads modules up to 256 MiB and builds its output at its exact size, so a 150 MB module peaks at under four times its size in the tool's memory instead of seven. The tool's memory is now sized for each module and charged to the page's shared-memory budget at that size: a page that cannot afford it refuses the launch as out of memory, and a module the tool cannot prepare within wasm32 fails with `WafflifyMemoryError`. The admitted-module store keeps entries up to 256 MiB, so a large program launches from the store after a reload.
