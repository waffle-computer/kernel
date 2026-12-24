---
"@waffle-os/runtime": patch
---

When the browser ends one of the runtime's Workers, the runtime notices it. The commands in that Worker end with the status 137, `onError` hears of it, and another Worker takes its place. If the next ones end too, or can't be started, the runtime keeps trying, with pauses that grow up to ten seconds. Until now such a command and all that came after it could wait for ever. `onError` also hears of an error that nobody caught in a Worker.
