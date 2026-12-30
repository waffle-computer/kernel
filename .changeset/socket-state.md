---
"@waffle-os/runtime": patch
---

With the Rust core, a loopback TCP connection can complete after a nonblocking call or a send timeout finds a full accept queue. A second nonblocking connect reports `EALREADY` while it waits. Socket descriptors also keep their own mode and timestamps across `dup` and `fork`, independently of a bound Unix path.
