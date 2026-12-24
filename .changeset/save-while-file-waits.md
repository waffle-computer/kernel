---
"@waffle-os/runtime": patch
---

In Safari, programs go on reading and saving when the volume's file has to grow while the page is busy, for up to a second and as long as there is room in the file. Before, they stood still until the page had time.
