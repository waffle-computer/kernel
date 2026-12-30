---
"@waffle-os/runtime": patch
---

- A program whose `BEGIN_FRAME_UPLOAD` got `EAGAIN` now receives `CODEC_READY` when there is memory for the upload, also when another program of the page held it. Before, a program that waited for a reply could wait for ever.
- The same now holds for `PROBE`, `CODEC_OPEN` and `CODEC_CONFIGURE` when too many configurations wait for the browser's answer. That `CODEC_READY` has codec ID 0.
- An AAC decoder takes an empty `description` as none, for ADTS.
