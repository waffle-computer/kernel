---
"@waffle-os/runtime": patch
---

Fix a crash of the whole Bun process after programs made thousands of system calls. Waffle kept views that follow the length of a growable buffer, and Bun's engine can free such a buffer while it is in use. Every view now has a fixed length and is renewed when the memory grows. Waffle no longer makes a program's `WebAssembly.Memory` resizable, so `memory.buffer` stays a fixed-length buffer that growth replaces: code that keeps it, or a view over it, must read `memory.buffer` again after growth.
