---
"@waffle-os/runtime": patch
---

In Safari, programs go on reading files while the volume's file has to grow and the page is busy. They also go on saving, for up to a second and as long as the file has room. Before, they stood still until the page had time.
