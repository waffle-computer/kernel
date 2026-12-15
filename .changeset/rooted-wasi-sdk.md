---
"@waffle-os/runtime": patch
---

Keep absolute and relative paths working after a profiled command closes or replaces its root preopen. Threads share the narrowed root rights and fork children inherit an independent copy. Build C and C++ commands with WASI SDK 35.0 and Waffle libc 0.4.24.
