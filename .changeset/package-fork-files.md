---
"@waffle-os/runtime": patch
---

A program from a package can fork when its build has put the copies for `fork` into files beside it. The package names them in `forkFiles`, and `registerProgram` takes them too. That works in Node and Bun as well.
