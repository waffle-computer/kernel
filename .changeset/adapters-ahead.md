---
"@waffle-os/runtime": patch
---

A program with an adapter starts faster. The Worker that waits for the next one loads the adapter's module meanwhile. With `preload: true` that includes the first start. What a module does at its top level now happens before there is a program, and also in a Worker that may never get one.
