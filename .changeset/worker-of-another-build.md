---
"@waffle-os/runtime": patch
---

A page whose Workers load a script from another build of the runtime now says so and asks for a reload, instead of starting with a Worker that reads the shared memory wrongly. This happens when a site gets new files while the page is open.
