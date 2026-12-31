---
"@waffle-os/runtime": patch
---

`argv0` is gone from the type of a package's program. The new kernel never had it, and 0.0.213 refused such a package with `NotBuiltYet`. Leave it out: every program gets the `argv` that it is started with.
