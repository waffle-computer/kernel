---
"@waffle-os/runtime": patch
---

Leaving a page in WebKit no longer loses its last save when the file in the browser's storage has to grow at that moment. The file now grows earlier, while the page can answer.
