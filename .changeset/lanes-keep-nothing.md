---
"@waffle-os/runtime": patch
---

A program with an adapter can start an ordinary one again while the browser has no memory for a moment: that one waits and then runs. It ended with 126 when the Worker that was to start it got no memory at once. If none comes within three seconds, it ends by `SIGKILL`, because nothing is kept back for it.
