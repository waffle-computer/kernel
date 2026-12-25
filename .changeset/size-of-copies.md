---
"@waffle-os/runtime": patch
---

A packed program has the size of each of its files of copies for `fork` beside the SHA-256, so a page stops reading a file that is longer. The format of packed programs is now 2, and programs packed in format 1 have to be built again.

When a download for `fork` fails, the page closes the connection. Before, a wrong answer that its server never ended stayed open.

A Worker that can't be sent the file for its `fork`, nor that there is no memory for it, doesn't keep the Workers after it from their answers. The page's `onError` hears of it.
