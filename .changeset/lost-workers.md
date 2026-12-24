---
"@waffle-os/runtime": patch
---

When the browser ends one of the runtime's Workers, the runtime notices it. The commands in that Worker end with the status 137, `onError` hears of it, and another Worker takes its place. Until now such a command and all that came after it could wait for ever. `onError` also hears of an error that nobody caught in a Worker.
