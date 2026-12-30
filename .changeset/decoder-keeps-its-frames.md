---
"@waffle-os/runtime": patch
---

- A video or sound decoder no longer fails with `ENOSPC` when frames arrive while the program still holds others. Every chunk it accepted delivers its frames, and only new chunks are refused with `EAGAIN` until the program releases some. A video decoder with more than 48 open frames, or a sound decoder with more than about 34 MiB of open sound, still fails, without ending the others.
- A FLAC or Vorbis decoder uses the sample rate and channels in its `description`. A missing or wrong `description` returns `ENOTSUP`, and so does an AAC configuration with more samples per second than 32 channels at 96 kHz.
- Replies that don't fit in the completion queue wait for the program instead of ending its connection with `ENOMEM`.
- After `EAGAIN`, the new reply `CODEC_READY` tells a program that the codec can take input again. Before, a program could wait for ever if the decoder made room without giving a frame.
- A signal that arrives while a program waits to send a codec command no longer ends its connection. `append` returns `EINTR` only while nothing of the command is written.
