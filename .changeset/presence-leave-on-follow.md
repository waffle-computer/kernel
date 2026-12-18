---
"@waffle-os/runtime": patch
---

Calling `presence.leave()` inside the first `onChange` that says the page follows no longer leaves a Web Lock request queued after `leave()` settles. A workspace's first start no longer leaves a `BroadcastChannel` open when the browser is slow to say which locks are held.
