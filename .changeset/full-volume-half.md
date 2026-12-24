---
"@waffle-os/runtime": patch
---

Let programs use nearly all of a volume that has reached the browser's storage limit. Before, a program that synced after every small write, as databases do, could be told that the disk was full while up to half of it was still free.
