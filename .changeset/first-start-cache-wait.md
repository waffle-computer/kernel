---
"@waffle-os/runtime": patch
---

The first start of a program no longer waits for the browser's Cache Storage. Waffle keeps programs it had to prepare in the page there, and a start waited for the answer however long it took. On a slow disk that could take half a minute in Firefox. A start now waits about 20 ms per MiB of program at most and then prepares the program itself. Programs under 4 MiB no longer use the cache at all, because preparing them again is as fast as finding them.
