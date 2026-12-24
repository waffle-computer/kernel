---
"@waffle-os/runtime": patch
---

Every plain file call of the page works on the new kernel: `stat`, `lookup`, `listFiles`, `resolvePath`, `move`, `chmod`, `sync`, `writeFileDurable`, `ifContent` and the state of saving. Behind a link the page can change only what a program can. `readFile` and `readText` of a directory fail with `EISDIR`. `@waffle-os/runtime/testing/filesystem` is back, without `root` for now.
