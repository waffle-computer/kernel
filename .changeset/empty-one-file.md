---
"@waffle-os/runtime": patch
---

Opening a file of more than 1 MiB with `O_TRUNC` empties exactly that file, also when another program renames, removes or replaces it at the same moment. Before, the renamed file could stay behind cut in the middle, and the file that got its name could lose its contents too.
