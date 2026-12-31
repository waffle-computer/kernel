---
"@waffle-os/runtime": patch
---

The new kernel installs programs: the `programs` option, `runtime.programs`, `installPrograms()`, `defineProgramPackage()` and `registerProgram()` work. A program or script is only loaded when somebody runs or preloads it, all who want it at the same time share one load, and a call installs all of its packages or nothing.

A program with a `prepared` receipt runs as its build made it, and can fork and have threads. Every released program is such a program. The option `preparedReceipts` does the same for programs that the page writes into files itself.

`registerProgram()` now creates the file by itself, and releasing the program removes it. A script in `registerProgram()`, launchers and `memoryGroups` throw `NotBuiltYet`.
