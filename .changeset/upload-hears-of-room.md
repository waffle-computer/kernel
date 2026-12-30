---
"@waffle-os/runtime": patch
---

- A program whose `BEGIN_FRAME_UPLOAD` got `EAGAIN` now receives `CODEC_READY` when there is memory for the upload, also when another program of the page held it. Before, a program that waited for a reply could wait for ever.
