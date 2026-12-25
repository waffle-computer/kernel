---
"@waffle-os/runtime": patch
---

A runtime starts sooner on the new kernel. Its disk Worker and its first Worker for programs load while the page loads the rest of the runtime. Before, each of them began only when the one before was ready.

`createRuntime()` on a page without cross-origin isolation throws `Page runtime requires SharedArrayBuffer and cross-origin isolation` again. Such a page got a runtime whose calls failed later, and couldn't make another one.
