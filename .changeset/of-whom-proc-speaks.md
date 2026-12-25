---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, `/proc` keeps speaking of the same process and the same program, as on Linux:

- An open file of `/proc/PID` never tells about a later process with that number. Nobody gets the number while such a file is open.
- `/proc/PID/exe` leads to the file that the program was started from, also when that was `/proc/self/exe`, a descriptor or a link that leads elsewhere by now. As before, a path of more than 216 bytes is cut off and leads nowhere.
- Where the links of a process lead is only for its user together with its group, and for root.
- `/proc/PID/cwd` can be read when the directory is gone. It says `/ (deleted)`, as the links of other removed files do.
