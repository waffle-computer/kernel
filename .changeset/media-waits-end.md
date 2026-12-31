---
"@waffle-os/runtime": patch
---

- `READ_FRAME` that got `EAGAIN` is now followed by `CODEC_READY` when its bytes fit in the download arena. Before, a program could wait for ever for room that a cancelled copy freed.
- The range of an uploaded frame is free before the reply to its command comes. Before, a thread that tried `arena_write` again at once could get `EAGAIN` and no later reply.
- A chunk or frame that a codec takes no longer cancels the `CODEC_READY` for one that it refused to another thread.
