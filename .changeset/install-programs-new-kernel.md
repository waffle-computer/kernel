---
"@waffle-os/runtime": patch
---

**Programs that were prepared for 0.0.212 or earlier don't start on this runtime**, among them all of `programs-v0.0.43`. If your app installs released programs, stay on 0.0.212 until there is a newer programs release. If you prepare programs yourself, prepare them again with this version. The start of an old program fails with `EIO`. Only the `onLoad` of `installPrograms()` or `registerProgram()` hears the reason, and for programs of `runtime.programs` it is in `runtime.programs.get(name).state.error`.

The new kernel installs programs: the `programs` option, `runtime.programs`, `installPrograms()`, `defineProgramPackage()` and `registerProgram()` work. A program or script is only loaded when somebody runs or preloads it, all who want it at the same time share one load, and a call installs all of its packages or nothing.

A program with a `prepared` receipt runs as its build made it, and can fork and have threads. The option `preparedReceipts` does the same for programs that the page writes into files itself.

`registerProgram()` now creates the file by itself, and releasing the program removes it. A script in `registerProgram()`, launchers and `memoryGroups` throw `NotBuiltYet`.
