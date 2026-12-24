---
"@waffle-os/runtime": patch
---

A page can register programs that bring JavaScript of their own. `runtime.registerAdapter(name, module)` names the module, and `registerProgram(path, { adapter: name, ... })` gives its default export to the program. The types are in `@waffle-os/runtime/adapter`. Links to such a program have the adapter too, and a copy, a file in its place or one that somebody has written to has none. When the module can't be loaded, the start fails with `ENOEXEC`, and `onError` says why.
