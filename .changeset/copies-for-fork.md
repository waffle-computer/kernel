---
"@waffle-os/runtime": patch
---

`loadProgramPacking()` in `@waffle-os/runtime/tooling` makes the copies of functions that a forked process goes on in when a program is built. Until now the page made them at the first `fork`. A recipe can name the functions that are on the stack in usual forks: `stageProgram` then publishes their copies as `<name>.fork.wasm` and all others as `<name>.fork-rest.wasm`, which a page asks for only when a fork needs them. `stagedProgramFiles()` lists the files.

The generated `<name>-prepared.ts` has the addresses of these files in `prepared.copies`, so programs of packages, `registerProgram()` and `preparedReceipts` find them. Rows of `/programs/manifest.json` name theirs in `copies`. If nobody names a file, or if it is missing or belongs to another build, the page makes the copies itself, and `onError` hears of the bad file.

A packed program says for which version of the runtime it was built. Another version refuses it with a message that says to build it again.

A program that is linked with `-pthread`, forks and never starts a thread can be prepared now. It was refused with "threaded fork: Spawn".
