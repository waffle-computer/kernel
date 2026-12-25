---
"@waffle-os/runtime": patch
---

A volume still opens when two power cuts follow each other closely. The first one had left a gap in what was saved, the next tab was closed in the middle of its first save, and the second one came while another tab was making its own first save. Until now the runtime could then refuse the volume as corrupt.
