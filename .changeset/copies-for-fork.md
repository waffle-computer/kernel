---
"@waffle-os/runtime": patch
---

`loadProgramPacking()` in `@waffle-os/runtime/tooling` makes the copies of functions that a forked process goes on in when a program is built. Until now the page made them at the first `fork`. A recipe can name the functions that are on the stack in usual forks: `stageProgram` then publishes their copies as `<name>.fork.wasm` and all others as `<name>.fork-rest.wasm`, which a page asks for only when a fork needs them. `stagedProgramFiles()` lists the files. If one is missing or belongs to another build, `fork` fails and the console names the file.

A program that is linked with `-pthread`, forks and never starts a thread can be prepared now. It was refused with "threaded fork: Spawn".
