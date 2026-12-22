---
"@waffle-os/runtime": patch
---

Mount and collect garbage on a badly fragmented workspace much faster. Adding a run of free blocks now finds its place by halving, where it used to scan every free run from the start. A workspace whose saved list of free blocks is damaged now fails to mount as corrupt, instead of failing later or reusing the wrong blocks.
