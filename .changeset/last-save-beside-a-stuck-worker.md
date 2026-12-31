---
"@waffle-os/runtime": patch
---

`dispose()` no longer loses the last changes when a Worker is stopped in the middle of a change to the shared files, for example by a program that computes without end. It ends that Worker, waits until the browser confirms its end, undoes the unfinished change and saves. When `dispose()` fails in several steps, its error names all of them.
