---
"@waffle-os/runtime": patch
---

`stageProgram()` accepts programs built by Go. Go's linker writes no maximum for the table and the memory. They now get those of a program from wasm-ld: the table its minimum, and the memory `privateMaximumPages` or 256 MiB. A maximum that the program has stays and is checked as before. A program that grows a table without a maximum is refused, and its producer has to declare one. Go also lists an import once for each package that declares it. `wasm-opt` merges these, and staging takes that for the same program. A function import that comes, goes, changes its type or has two types is refused.
