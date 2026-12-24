---
"@waffle-os/runtime": patch
---

In Safari, programs go on reading files while the page is busy. They also go on saving, for up to a second and as long as the volume's file has room. Before, they stood still until the page had time. A volume also stays open when the browser's storage restarts at such a moment and the file is opened again.
