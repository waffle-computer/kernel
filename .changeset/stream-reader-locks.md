---
"@waffle-os/runtime": patch
"@waffle-os/relay": patch
---

Program downloads, command input, network requests and the relay client no longer freeze a page in Safari. They called `releaseLock()` on stream readers, and a garbage collection that starts during that call can stop the page or Worker for good ([WebKit bug 326046](https://bugs.webkit.org/show_bug.cgi?id=326046)).

A stream you pass to Waffle now stays locked after Waffle is done with it. This affects a command's `stdin`, the streams an outbound connector returns, and the output of a terminal passed to `shareTerminal`. Give each command its own `stdin` stream: a finished one passed to a second command used to read as empty and now throws. Waffle also cancels a `stdin` stream or preview request body that gives it something other than bytes.
