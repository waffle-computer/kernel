---
"@waffle-os/runtime": patch
---

Let people delete files when their device is full, and save that. Before, the browser refused even the few blocks that a deletion needs, so it stayed in memory, and the files were back after a reload. For this, each volume that programs write to takes about 20 MiB more on the device. They are written once, while nothing else is being saved and the page is visible, and the volume also works where there is no room for them.
