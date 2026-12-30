---
"@waffle-os/runtime": patch
---

In the Rust core, a long `read` or `write` stays in the file that it began with. A signal handler that ran while the call waited for the disk could put another file at its descriptor, for example with `dup2`. The rest of a `write` then went into that file, and the call still answered that everything was written. The handler now runs when the call is over, as on Linux.
