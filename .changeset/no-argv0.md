---
"@waffle-os/runtime": patch
---

A program of a package has no `argv0` any more. Python was the only one that needed it, and now finds its library without it.
