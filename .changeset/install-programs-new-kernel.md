---
"@waffle-os/runtime": patch
---

The new kernel installs programs: the `programs` option, `runtime.programs`, `installPrograms()`, `defineProgramPackage()` and `registerProgram()` work. A program or script is only loaded when somebody runs or preloads it, all who want it at the same time share one load, and a call installs all of its packages or nothing.

`registerProgram()` now creates the file by itself, and releasing the program removes it. Adapters, launchers, `argv0`, `preparedReceipts` and `memoryGroups` throw `NotBuiltYet` for now.
