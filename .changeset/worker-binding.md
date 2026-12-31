---
"@waffle-os/runtime": patch
---

Program Workers and the Worker serving JavaScript applications can now run with the Rust kernel alone. They use the same process callbacks for signal handlers, child starts and files that arrive on demand. TypeScript remains the default.
