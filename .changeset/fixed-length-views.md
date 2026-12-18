---
"@waffle-os/runtime": patch
---

Fix a crash of the whole Bun process after programs made thousands of system calls. Waffle kept views that follow the length of a growable buffer, and Bun's engine can free such a buffer while it is in use. Views over shared memory now have a fixed length and are renewed when the memory grows. In Bun, Waffle also no longer makes a program's private (unshared) `WebAssembly.Memory` resizable: its `memory.buffer` is a fixed-length buffer that growth detaches, so code that keeps it, or a view over it, must read `memory.buffer` again after growth. Browsers keep the resizable buffer. The second argument of `memoryViews` in the worker adapter changed from `"allowed" | "forbidden"` to an options object: `"forbidden"` becomes `{ resizePrivateMemory: false }`. Its type, `MemoryViewOptions`, is exported too.
